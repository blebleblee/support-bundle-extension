import {
  AGENT_DS_PREFIX,
  APP_LABEL,
  BASE_NAMESPACES,
  BUNDLE_PREFIX,
  BundleError,
  BundleManagerClient,
  CORE_READ_RESOURCES,
  CREATED_BY_LABEL,
  DEFAULT_IMAGE,
  imagePath,
  DEFAULT_NODE_TIMEOUT,
  EXCLUDED_RESOURCES,
  FINISHED_TTL_SECONDS,
  LEGACY_NAME,
  LEGACY_RBAC_NAME,
  LOCAL_CLUSTER_NAMESPACES,
  MANAGED_BY,
  MANAGED_BY_LABEL,
  MANAGER_PREFIX,
  OLD_LAYOUT_NAMESPACE,
  PSA_LABELS,
  RUN_NAMESPACE_PREFIX,
  RUN_ROLE_RULES,
  START_GRACE_MS,
  TOKEN_SECRET_PREFIX,
  DISCOVERY_CONCURRENCY,
  BASE_TOLERATION_KEYS,
  MANAGER_BACKOFF_LIMIT,
  RBAC_PREFIX,
  REQUEST_TIMEOUT_MS,
  RUN_DEADLINE_SECONDS,
  RUN_LABEL,
  computeNamespaces,
  errorText,
  invalidNamespaces,
  resolveImage,
  isRegistryRewrite,
  runDeadlineSeconds,
  isHttpUrl,
  literalEnv,
  PUBLIC_REGISTRIES,
  APP_NAMESPACES,
  EXTEND_SECONDS,
  MAX_DEADLINE_SECONDS,
  MAX_AFFINITY_NODES,
  MANAGER_DISK_REQUEST,
  SUPPORTCONFIG_NODE_TIMEOUT,
  durationSeconds,
  effectiveNodeTimeout,
  checkTimes,
  isWebhookUnavailable,
  isWebhookDenial,
  DEFAULT_TIMEOUT_MINUTES,
  TIMEOUT_MARGIN_MINUTES,
} from '../utils/bundle-manager';
import {
  FakeK8s, FakeK8sOptions, K8sObj, NODES, RecordedCall, k8sError, matchesSelector, mergePatch, parseK8sPath
} from './fake-k8s';

/** `cattle-system`: where 0.3 runs and the pre-0.2 objects lived; new runs never use it. */
const NS = OLD_LAYOUT_NAMESPACE;
const RBAC = '/apis/rbac.authorization.k8s.io/v1';
const CLUSTER_ROLES = `${ RBAC }/clusterroles`;
const CLUSTER_ROLE_BINDINGS = `${ RBAC }/clusterrolebindings`;
const ROLES = `${ RBAC }/namespaces/${ NS }/roles`;
const ROLE_BINDINGS = `${ RBAC }/namespaces/${ NS }/rolebindings`;
const SERVICE_ACCOUNTS = `/api/v1/namespaces/${ NS }/serviceaccounts`;
const SERVICES = `/api/v1/namespaces/${ NS }/services`;
const PODS = `/api/v1/namespaces/${ NS }/pods`;
const NAMESPACES = '/api/v1/namespaces';
const ALL_JOBS = '/apis/batch/v1/jobs';
const JOBS = `/apis/batch/v1/namespaces/${ NS }/jobs`;
const DEPLOYMENTS = `/apis/apps/v1/namespaces/${ NS }/deployments`;
const DAEMONSETS = `/apis/apps/v1/namespaces/${ NS }/daemonsets`;
const SSAR = '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews';

/** Old-layout and cluster-scoped collections a run (of any version) writes to. */
const RUN_COLLECTIONS = [CLUSTER_ROLES, CLUSTER_ROLE_BINDINGS, ROLES, ROLE_BINDINGS, SERVICE_ACCOUNTS, SERVICES, JOBS, PODS, DAEMONSETS];

const MANAGED = { [CREATED_BY_LABEL]: 'true' };

/** Collection paths in one namespace. */
function nsPaths(ns: string) {
  return {
    ns,
    nsItem:          `${ NAMESPACES }/${ ns }`,
    jobs:            `/apis/batch/v1/namespaces/${ ns }/jobs`,
    pods:            `/api/v1/namespaces/${ ns }/pods`,
    events:          `/api/v1/namespaces/${ ns }/events`,
    services:        `/api/v1/namespaces/${ ns }/services`,
    serviceAccounts: `/api/v1/namespaces/${ ns }/serviceaccounts`,
    secrets:         `/api/v1/namespaces/${ ns }/secrets`,
    roles:           `${ RBAC }/namespaces/${ ns }/roles`,
    roleBindings:    `${ RBAC }/namespaces/${ ns }/rolebindings`,
    daemonsets:      `/apis/apps/v1/namespaces/${ ns }/daemonsets`,
  };
}

/** A path regex for a collection in any run namespace. */
const inRunNs = (rest: string) => new RegExp(`^/api(s/[^/]+)?/v1/namespaces/${ RUN_NAMESPACE_PREFIX }[^/]+/${ rest }$`);

/** Every pod, in any namespace. */
function allPods(fake: FakeK8s): K8sObj[] {
  return Array.from(fake.objects.entries()).filter(([k]) => /^\/api\/v1\/namespaces\/[^/]+\/pods\/[^/]+$/.test(k)).map(([, o]) => o);
}

interface Container {
  name: string;
  image: string;
  args: string[];
  env: Array<{ name: string; value?: string }>;
  resources: { requests?: Record<string, string>; limits?: Record<string, string> };
  securityContext?: Record<string, unknown>;
}

interface JobSpec {
  suspend?: boolean;
  backoffLimit: number;
  activeDeadlineSeconds: number;
  ttlSecondsAfterFinished: number;
  template: {
    metadata: { labels: Record<string, string> };
    spec: {
      serviceAccountName: string;
      restartPolicy: string;
      nodeSelector: Record<string, string>;
      affinity?: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: Array<Record<string, unknown>> } } };
      tolerations: Array<Record<string, string>>;
      containers: Container[];
      volumes: Array<{ name: string; emptyDir?: { sizeLimit?: string } }>;
    };
  };
}

interface Rule { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] }

/** The read rules of a run's ClusterRole, without its self-cleanup rules (those name their objects). */
function readRulesOf(fake: FakeK8s, client: BundleManagerClient): Rule[] {
  const role = fake.get(`${ CLUSTER_ROLES }/${ RBAC_PREFIX }${ client.bundleName.slice(BUNDLE_PREFIX.length) }`) as K8sObj & { rules: Rule[] };

  return role.rules.filter((r) => !r.resourceNames);
}

/** Per-run names of a client after its start. */
function names(client: BundleManagerClient) {
  const id = client.bundleName.slice(BUNDLE_PREFIX.length);

  return {
    id,
    manager: `${ MANAGER_PREFIX }${ id }`,
    rbac:    `${ RBAC_PREFIX }${ id }`,
    ...nsPaths(client.namespace),
    job:     `${ nsPaths(client.namespace).jobs }/${ MANAGER_PREFIX }${ id }`,
    secret:  `${ nsPaths(client.namespace).secrets }/${ TOKEN_SECRET_PREFIX }${ id }`,
  };
}

/** Item paths of every object a run creates. */
function runObjects(client: BundleManagerClient): string[] {
  const n = names(client);

  return [
    n.nsItem,
    n.job,
    n.secret,
    `${ n.services }/${ n.manager }`,
    `${ n.serviceAccounts }/${ n.rbac }`,
    `${ n.roles }/${ n.rbac }`,
    `${ n.roleBindings }/${ n.rbac }`,
    `${ CLUSTER_ROLES }/${ n.rbac }`,
    `${ CLUSTER_ROLE_BINDINGS }/${ n.rbac }`,
  ];
}

function jobSpec(job: K8sObj | undefined): JobSpec {
  return (job as { spec: JobSpec }).spec;
}

function container(job: K8sObj | undefined): Container {
  return jobSpec(job).template.spec.containers[0];
}

function envOf(job: K8sObj | undefined): Record<string, string | undefined> {
  return Object.fromEntries(container(job).env.map((e) => [e.name, e.value]));
}

/** Legacy discovery data of the default fake cluster. */
const GROUP_RESOURCES = {
  apps:                        [{ resource: 'deployments', verbs: ['get', 'list', 'watch'] }, { resource: 'daemonsets', verbs: ['get', 'list', 'watch'] }],
  batch:                       [{ resource: 'jobs', verbs: ['get', 'list', 'watch'] }],
  'rbac.authorization.k8s.io': [{ resource: 'roles', verbs: ['get', 'list', 'watch'] }],
  'management.cattle.io':      [
    { resource: 'clusters', verbs: ['get', 'list', 'watch'] },
    { resource: 'tokens', verbs: ['get', 'list', 'watch'] },
    { resource: 'authconfigs', verbs: ['get', 'list', 'watch'] },
    { resource: 'users', verbs: ['get', 'list', 'watch'] },
    { resource: 'settings', verbs: ['get', 'list', 'watch'] },
  ],
};

function seedNamespaces(fake: FakeK8s, list: string[]): void {
  list.forEach((name) => fake.seed(NAMESPACES, {
    apiVersion: 'v1', kind: 'Namespace', metadata: { name }
  }));
}

function newFake(opts: FakeK8sOptions = {}): FakeK8s {
  const fake = new FakeK8s({ groupResources: GROUP_RESOURCES, ...opts });

  seedNamespaces(fake, ['default', 'kube-system', 'cattle-system', 'cert-manager']);

  return fake;
}

function newClient(fake: FakeK8s, clusterId = 'c-m-test'): BundleManagerClient {
  return new BundleManagerClient(clusterId, fake);
}

/** Objects a run left in the cluster once the garbage collector has caught up. */
function leftovers(fake: FakeK8s): string[] {
  fake.runNamespaceController();

  return Array.from(fake.objects.keys())
    .filter((k) => k.includes(`/namespaces/${ RUN_NAMESPACE_PREFIX }`) || RUN_COLLECTIONS.some((c) => k.startsWith(`${ c }/`)))
    .sort();
}

const writes = (fake: FakeK8s, from = 0) => fake.calls.slice(from).filter((c) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(c.method) && c.path !== SSAR);

/**
 * Hides existing runs from the next start's busy check and sweep, as if both dialogs had started
 * at the same moment.
 */
function hideFromNextStart(fake: FakeK8s): void {
  // The busy check lists Jobs and namespaces; the sweep namespaces and cluster RBAC.
  ([[ALL_JOBS, 1], [NAMESPACES, 2], [CLUSTER_ROLE_BINDINGS, 1], [CLUSTER_ROLES, 1]] as Array<[string, number]>).forEach(([c, times]) => {
    fake.on('GET', new RegExp(`^${ c }$`), () => ({ items: [] }), times);
  });
}

describe('fake Kubernetes API', () => {
  const base = '/k8s/clusters/x';
  const req = (fake: FakeK8s, path: string, extra: Record<string, unknown> = {}) => fake.dispatch('management/request', { url: `${ base }${ path }`, ...extra });

  it('parses core, group, namespaced, cluster-scoped and proxy paths', () => {
    expect(parseK8sPath('/api/v1/namespaces')).toStrictEqual(expect.objectContaining({ collection: '/api/v1/namespaces', name: undefined }));
    expect(parseK8sPath('/api/v1/namespaces/foo')).toStrictEqual(expect.objectContaining({ collection: '/api/v1/namespaces', name: 'foo' }));
    expect(parseK8sPath(`${ PODS }/p`)).toStrictEqual(expect.objectContaining({
      collection: PODS, namespace: NS, name: 'p'
    }));
    expect(parseK8sPath(`${ CLUSTER_ROLES }/x`)).toStrictEqual(expect.objectContaining({ collection: CLUSTER_ROLES, name: 'x' }));
    expect(parseK8sPath(`${ SERVICES }/http:svc:8080/proxy/status`)).toStrictEqual(expect.objectContaining({ subresource: 'proxy/status' }));
  });

  it('matches equality, inequality and existence selector terms', () => {
    const labels: Record<string, string> = { a: '1', b: '2' };
    const get = (k: string) => labels[k];

    expect(matchesSelector(get, 'a=1,b==2')).toBe(true);
    expect(matchesSelector(get, 'a=1,b=3')).toBe(false);
    expect(matchesSelector(get, 'a!=2')).toBe(true);
    expect(matchesSelector(get, 'c')).toBe(false);
    expect(matchesSelector(get, null)).toBe(true);
  });

  it('applies a merge patch, removing null keys', () => {
    expect(mergePatch({ a: { b: 1, c: 2 }, d: 3 }, { a: { c: null, e: 4 }, d: [1] })).toStrictEqual({ a: { b: 1, e: 4 }, d: [1] });
  });

  it('creates, conflicts, lists by encoded selector, replaces, patches and deletes', async() => {
    const fake = new FakeK8s();

    seedNamespaces(fake, [NS]);
    const body = { metadata: { name: 'a', labels: { 'rancher/run': 'r1' } } };
    const created = await req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: body }) as K8sObj;

    expect(created.metadata?.uid).toBeTruthy();
    expect(created.metadata?.namespace).toBe(NS);
    await expect(req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: body })).rejects.toMatchObject({ code: 409, kind: 'Status' });

    const list = await req(fake, `${ SERVICE_ACCOUNTS }?labelSelector=${ encodeURIComponent('rancher/run=r1') }`) as { items: K8sObj[] };

    expect(list.items).toHaveLength(1);
    await expect(req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'PUT', data: { metadata: { name: 'a', resourceVersion: '1' } } })).rejects.toMatchObject({ code: 409 });
    await req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'PUT', data: { metadata: { name: 'a', resourceVersion: created.metadata?.resourceVersion } } });
    await req(fake, `${ SERVICE_ACCOUNTS }/a`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, data: { metadata: { labels: { x: 'y' } } }
    });
    expect(fake.get(`${ SERVICE_ACCOUNTS }/a`)?.metadata?.labels).toStrictEqual({ x: 'y' });

    await req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'DELETE' });
    const err = await req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'DELETE' }).catch((e: unknown) => e) as Record<string, unknown>;

    expect(err).toMatchObject({
      kind: 'Status', reason: 'NotFound', code: 404
    });
    expect(Object.keys(err)).not.toContain('_status');
    expect(err._status).toBe(404);
  });

  it('rejects a PATCH that is not a merge patch, and a body for another namespace', async() => {
    const fake = new FakeK8s();

    fake.seed(SERVICE_ACCOUNTS, { metadata: { name: 'a' } });
    await expect(req(fake, `${ SERVICE_ACCOUNTS }/a`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, data: {}
    })).rejects.toMatchObject({ code: 415 });
    await expect(req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: { metadata: { name: 'b', namespace: 'other' } } })).rejects.toMatchObject({ code: 400 });
  });

  it('honours a uid precondition on delete', async() => {
    const fake = new FakeK8s();

    fake.seed(SERVICE_ACCOUNTS, { metadata: { name: 'a', uid: 'u-1' } });
    await expect(req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'DELETE', data: { preconditions: { uid: 'u-2' } } })).rejects.toMatchObject({ code: 409, reason: 'Conflict' });
    expect(fake.has(`${ SERVICE_ACCOUNTS }/a`)).toBe(true);
    await req(fake, `${ SERVICE_ACCOUNTS }/a`, { method: 'DELETE', data: { preconditions: { uid: 'u-1' } } });
    expect(fake.has(`${ SERVICE_ACCOUNTS }/a`)).toBe(false);
  });

  it('collects dependents in the background, including those of a cluster-scoped owner', async() => {
    const fake = new FakeK8s();
    const cr = fake.seed(CLUSTER_ROLES, { metadata: { name: 'cr' } });
    const job = fake.seed(JOBS, { metadata: { name: 'j' } });

    fake.seed(CLUSTER_ROLE_BINDINGS, { metadata: { name: 'crb', ownerReferences: [{ kind: 'ClusterRole', uid: cr.metadata?.uid }] } });
    fake.seed(SERVICES, { metadata: { name: 'svc', ownerReferences: [{ kind: 'Job', uid: job.metadata?.uid }] } });
    fake.seed(ROLES, { metadata: { name: 'r', ownerReferences: [{ kind: 'ClusterRole', uid: cr.metadata?.uid }] } });

    await req(fake, `${ CLUSTER_ROLES }/cr`, { method: 'DELETE' });
    // Background propagation: the dependents are still there right after the delete.
    expect(fake.has(`${ CLUSTER_ROLE_BINDINGS }/crb`)).toBe(true);
    fake.runGc();
    expect(fake.has(`${ CLUSTER_ROLE_BINDINGS }/crb`)).toBe(false);
    expect(fake.has(`${ ROLES }/r`)).toBe(false);
    expect(fake.has(`${ SERVICES }/svc`)).toBe(true);
  });

  it('collects an object created with an owner that no longer exists', () => {
    const fake = new FakeK8s();

    fake.seed(SERVICES, { metadata: { name: 'svc', ownerReferences: [{ kind: 'Job', uid: 'gone' }] } });
    fake.runGc();
    expect(fake.has(`${ SERVICES }/svc`)).toBe(false);
  });

  it('never collects a cluster-scoped object with a namespaced owner kind', () => {
    const fake = new FakeK8s();

    fake.seed(CLUSTER_ROLE_BINDINGS, { metadata: { name: 'crb', ownerReferences: [{ kind: 'Job', uid: 'gone' }] } });
    fake.runGc();
    expect(fake.has(`${ CLUSTER_ROLE_BINDINGS }/crb`)).toBe(true);
  });

  it('keeps a dependent while one of its owners exists', () => {
    const fake = new FakeK8s();
    const a = fake.seed(JOBS, { metadata: { name: 'a' } });

    fake.seed(SERVICES, { metadata: { name: 'svc', ownerReferences: [{ kind: 'Job', uid: 'gone' }, { kind: 'Job', uid: a.metadata?.uid }] } });
    fake.runGc();
    expect(fake.has(`${ SERVICES }/svc`)).toBe(true);
  });

  it('creates no pod for a suspended Job, and one when it is unsuspended', async() => {
    const fake = new FakeK8s({ jobController: true });

    seedNamespaces(fake, [NS]);

    fake.addNode('n1');
    await req(fake, JOBS, { method: 'POST', data: { metadata: { name: 'j' }, spec: { suspend: true, template: { metadata: { labels: { a: 'b' } }, spec: {} } } } });
    expect(fake.list(PODS)).toHaveLength(0);
    await req(fake, `${ JOBS }/j`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/merge-patch+json' }, data: { spec: { suspend: false } }
    });
    const pods = fake.list(PODS);

    expect(pods).toHaveLength(1);
    expect(pods[0].metadata?.labels?.a).toBe('b');
    expect((pods[0].spec as { nodeName?: string }).nodeName).toBe('n1');
  });

  it('creates namespaced objects only in a namespace that exists and is not terminating', async() => {
    const fake = new FakeK8s();

    await expect(req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: { metadata: { name: 'a' } } })).rejects.toMatchObject({ code: 404 });
    await req(fake, NAMESPACES, { method: 'POST', data: { metadata: { name: NS } } });
    await req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: { metadata: { name: 'a' } } });
    await req(fake, `${ NAMESPACES }/${ NS }`, { method: 'DELETE' });
    await expect(req(fake, SERVICE_ACCOUNTS, { method: 'POST', data: { metadata: { name: 'b' } } })).rejects.toMatchObject({ code: 403 });
  });

  it('terminates a namespace asynchronously, with everything in it and its dependents', async() => {
    const fake = new FakeK8s();
    const ns = await req(fake, NAMESPACES, { method: 'POST', data: { metadata: { name: 'run' } } }) as K8sObj;
    const p = nsPaths('run');

    await req(fake, p.serviceAccounts, { method: 'POST', data: { metadata: { name: 'sa' } } });
    fake.seed(CLUSTER_ROLES, { metadata: { name: 'cr', ownerReferences: [{ kind: 'Namespace', uid: ns.metadata?.uid }] } });
    fake.seed(SERVICE_ACCOUNTS, { metadata: { name: 'elsewhere' } });

    const deleted = await req(fake, p.nsItem, { method: 'DELETE' }) as K8sObj;

    expect(deleted.metadata?.deletionTimestamp).toBeTruthy();
    expect(fake.has(`${ p.serviceAccounts }/sa`)).toBe(true);
    await expect(req(fake, p.nsItem, { method: 'DELETE' })).rejects.toMatchObject({ code: 409 });
    fake.runNamespaceController();
    expect(fake.has(p.nsItem)).toBe(false);
    expect(fake.has(`${ p.serviceAccounts }/sa`)).toBe(false);
    expect(fake.has(`${ CLUSTER_ROLES }/cr`)).toBe(false);
    expect(fake.has(`${ SERVICE_ACCOUNTS }/elsewhere`)).toBe(true);
  });

  it('lists a namespaced resource across all namespaces, by label', async() => {
    const fake = new FakeK8s();

    fake.seed(JOBS, { metadata: { name: 'a', labels: MANAGED } });
    fake.seed(nsPaths('other').jobs, { metadata: { name: 'b', labels: MANAGED } });
    fake.seed(nsPaths('other').jobs, { metadata: { name: 'c' } });
    const list = await req(fake, `${ ALL_JOBS }?labelSelector=${ encodeURIComponent(`${ CREATED_BY_LABEL }=true`) }`) as { items: K8sObj[] };

    expect(list.items.map((j) => `${ j.metadata?.namespace }/${ j.metadata?.name }`).sort()).toStrictEqual([`${ NS }/a`, 'other/b']);
  });

  it('serves legacy per-group discovery, and 404 for groups without data', async() => {
    const fake = new FakeK8s({ apiGroups: ['broken.io'], groupResources: { apps: [{ resource: 'deployments', verbs: ['list'] }] } });

    await expect(req(fake, '/apis')).resolves.toMatchObject({ groups: [{ name: 'broken.io' }, { name: 'apps', preferredVersion: { groupVersion: 'apps/v1' } }] });
    await expect(req(fake, '/apis/apps/v1')).resolves.toMatchObject({ resources: [{ name: 'deployments', verbs: ['list'] }] });
    await expect(req(fake, '/apis/broken.io/v1')).rejects.toMatchObject({ code: 404 });
  });

  it('answers the API group list and access reviews', async() => {
    const fake = new FakeK8s({ apiGroups: ['apps'], access: (a) => a.resource !== 'secrets' });

    await expect(req(fake, '/apis')).resolves.toMatchObject({ groups: [{ name: 'apps' }] });
    await expect(req(fake, SSAR, { method: 'POST', data: { spec: { resourceAttributes: { verb: 'get', resource: 'secrets' } } } })).resolves.toMatchObject({ status: { allowed: false } });
    await expect(req(fake, SSAR, { method: 'POST', data: { spec: { resourceAttributes: { verb: 'get', resource: 'pods' } } } })).resolves.toMatchObject({ status: { allowed: true } });
  });

  it('forbids and hangs requests on demand', async() => {
    const fake = new FakeK8s().forbid('GET', /^\/api\/v1\/nodes$/).hang('GET', /^\/apis$/);

    await expect(req(fake, NODES)).rejects.toMatchObject({ code: 403 });
    let settled = false;

    req(fake, '/apis').then(() => {
      settled = true;
    }, () => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).toBe(false);
    expect(fake.hung).toHaveLength(1);
  });
});

describe('resolveImage', () => {
  it('returns the image unchanged without a registry', () => {
    expect(resolveImage('rancher/x:1')).toBe('rancher/x:1');
    expect(resolveImage('rancher/x:1', '')).toBe('rancher/x:1');
    expect(resolveImage('rancher/x:1', '   ')).toBe('rancher/x:1');
  });

  it('falls back to the default image', () => {
    expect(resolveImage()).toBe(DEFAULT_IMAGE);
    expect(resolveImage('')).toBe(DEFAULT_IMAGE);
    expect(resolveImage(undefined, 'reg.io')).toBe(`reg.io/${ imagePath(DEFAULT_IMAGE) }`);
  });

  it('moves the default image to the system-default-registry, keeping its repository path and digest', () => {
    expect(imagePath(DEFAULT_IMAGE)).not.toBe(DEFAULT_IMAGE);
    expect(resolveImage(DEFAULT_IMAGE, 'mirror.local:5000')).toBe(`mirror.local:5000/${ imagePath(DEFAULT_IMAGE) }`);
    expect(resolveImage(DEFAULT_IMAGE, 'mirror.local:5000')).toMatch(/^mirror\.local:5000\/[^/]+\/support-bundle-kit:[^@]+@sha256:[0-9a-f]{64}$/);
    expect(imagePath('busybox')).toBe('busybox');
    expect(imagePath('rancher/x:1')).toBe('rancher/x:1');
    expect(imagePath('localhost/x:1')).toBe('x:1');
  });

  it('prefixes the system-default-registry, dropping trailing slashes', () => {
    expect(resolveImage('rancher/x:1', 'reg.io')).toBe('reg.io/rancher/x:1');
    expect(resolveImage('busybox', 'reg.io:5000')).toBe('reg.io:5000/busybox');
    expect(resolveImage(' rancher/x:1 ', ' reg.io ')).toBe('reg.io/rancher/x:1');
    expect(resolveImage('rancher/x:1', 'reg.io//')).toBe('reg.io/rancher/x:1');
  });

  it('does not move the default image to a public registry', () => {
    expect(PUBLIC_REGISTRIES).toStrictEqual(['registry.rancher.com', 'registry.suse.com', 'docker.io', 'index.docker.io', 'registry-1.docker.io']);
    PUBLIC_REGISTRIES.forEach((reg) => {
      expect(resolveImage(DEFAULT_IMAGE, reg)).toBe(DEFAULT_IMAGE);
      expect(resolveImage(DEFAULT_IMAGE, `${ reg.toUpperCase() }/`)).toBe(DEFAULT_IMAGE);
      expect(isRegistryRewrite(reg)).toBe(false);
    });
    expect(isRegistryRewrite('')).toBe(false);
    expect(isRegistryRewrite('mirror.local:5000')).toBe(true);
    // A custom registry-less image still gets the prefix; on a public registry that is harmless.
    expect(resolveImage('rancher/x:1', 'registry.suse.com')).toBe('registry.suse.com/rancher/x:1');
  });

  it('leaves an image that already names a registry alone', () => {
    expect(resolveImage('registry.example.com/x:1', 'reg.io')).toBe('registry.example.com/x:1');
    expect(resolveImage('localhost:5000/x', 'reg.io')).toBe('localhost:5000/x');
    expect(resolveImage('localhost/x', 'reg.io')).toBe('localhost/x');
  });
});

describe('errorText', () => {
  it('reads a Kubernetes Status with the hidden _status code', () => {
    expect(errorText(k8sError(403, 'jobs.batch is forbidden'))).toBe('jobs.batch is forbidden (HTTP 403)');
  });

  it('uses data.message and _statusText', () => {
    expect(errorText({ data: { message: 'nope' }, status: 500 })).toBe('nope (HTTP 500)');
    expect(errorText({ _statusText: 'Bad Gateway', _status: 502 })).toBe('Bad Gateway (HTTP 502)');
    expect(errorText({ _status: 503 })).toBe('HTTP 503');
  });

  it('returns the detail of a BundleError, or nothing', () => {
    expect(errorText(new BundleError('busy', 'rancher-bundle-x'))).toBe('rancher-bundle-x');
    expect(errorText(new BundleError('cleanup'))).toBe('');
  });

  it('returns an empty string when there is nothing useful', () => {
    const circular: Record<string, unknown> = { a: 1 };

    circular.self = circular;

    expect(errorText(undefined)).toBe('');
    expect(errorText(null)).toBe('');
    expect(errorText(circular)).toBe('');
    expect(errorText(() => undefined)).toBe('');
  });

  it('handles strings and errors, and never prints [object Object]', () => {
    expect(errorText('plain')).toBe('plain');
    expect(errorText(new Error('boom'))).toBe('boom');
    expect(errorText(new TypeError(''))).toBe('');
    expect(errorText({ foo: 'bar' })).toBe('{"foo":"bar"}');
    [{}, { foo: 'bar' }, [], 42].forEach((v) => expect(errorText(v)).not.toContain('[object'));
  });
});

describe('invalidNamespaces', () => {
  it('returns trimmed names that are not RFC 1123 labels, ignoring blanks', () => {
    expect(invalidNamespaces([' ok ', '', '  ', 'Bad_NS', '-x', 'a'.repeat(64), 'a'.repeat(63)])).toStrictEqual(['Bad_NS', '-x', 'a'.repeat(64)]);
  });
});

describe('computeNamespaces', () => {
  const always = ['default', 'kube-system', 'cattle-system'];

  it('collects the base namespaces on a downstream cluster when nothing is known', () => {
    const out = computeNamespaces('c-m-abcd1234');

    expect(out).toStrictEqual(expect.arrayContaining(BASE_NAMESPACES));
    LOCAL_CLUSTER_NAMESPACES.forEach((ns) => expect(out).not.toContain(ns));
  });

  it('adds the Rancher namespaces on the local cluster', () => {
    expect(computeNamespaces('local')).toStrictEqual(expect.arrayContaining([...BASE_NAMESPACES, ...LOCAL_CLUSTER_NAMESPACES]));
  });

  it('limits to existing namespaces but always keeps the manager namespaces', () => {
    expect(computeNamespaces('c-m-abcd1234', [], ['cert-manager', 'something-else']).sort()).toStrictEqual([...always, 'cert-manager'].sort());
    expect(computeNamespaces('local', [], []).sort()).toStrictEqual([...always].sort());
  });

  it('adds c-* and c-m-* cluster namespaces only on the local cluster', () => {
    const existing = ['fleet-default', 'c-abcde', 'c-m-abcd1234', 'c-m-toolongname1', 'c-AB', 'cattle-system', 'p-xyz12'];
    const local = computeNamespaces('local', [], existing);

    expect(local).toStrictEqual(expect.arrayContaining(['fleet-default', 'c-abcde', 'c-m-abcd1234']));
    ['c-m-toolongname1', 'c-AB', 'p-xyz12'].forEach((ns) => expect(local).not.toContain(ns));
    const downstream = computeNamespaces('c-m-abcd1234', [], existing);

    ['c-abcde', 'c-m-abcd1234', 'fleet-default'].forEach((ns) => expect(downstream).not.toContain(ns));
  });

  it('keeps valid extra namespaces (trimmed) even when not listed, drops invalid ones, de-duplicates', () => {
    const out = computeNamespaces('c-m-abcd1234', [' my-app ', '', '  ', 'kube-system', 'my-app', 'Bad_NS'], ['kube-system']);

    expect(out).toContain('my-app');
    expect(out).not.toContain('');
    expect(out).not.toContain('Bad_NS');
    expect(new Set(out).size).toBe(out.length);
  });
});

describe('BundleManagerClient', () => {
  it('refuses an empty cluster ID', () => {
    expect(() => new BundleManagerClient('', new FakeK8s())).toThrow('No cluster selected');
  });

  it('builds the proxy URL from the run name and adds the token to the download URL', async() => {
    const fake = newFake();
    const client = newClient(fake);

    expect(client.downloadUrl).toBe(`${ client.proxyBase }/bundle`);
    await client.startCollection();
    const { manager } = names(client);

    expect(client.managerName).toBe(manager);
    expect(client.namespace).toBe(`${ RUN_NAMESPACE_PREFIX }${ manager.slice(MANAGER_PREFIX.length) }`);
    expect(client.proxyBase).toBe(`/k8s/clusters/c-m-test/api/v1/namespaces/${ client.namespace }/services/http:${ manager }:8080/proxy`);
    expect(client.accessToken).toMatch(/^[0-9a-f]{32}$/);
    expect(client.downloadUrl).toBe(`${ client.proxyBase }/bundle?token=${ client.accessToken }`);
  });

  it('uses the store named in the constructor', async() => {
    const fake = new FakeK8s();

    await new BundleManagerClient('c-m-test', fake, 'cluster').listNamespaces();
    expect(fake.calls[0].action).toBe('cluster/request');
  });

  it('sends every request with a timeout, without redirecting on 401, through management/request', async() => {
    const fake = newFake();
    const client = newClient(fake);

    client.requestTimeoutMs = 1234;
    fake.on('GET', /\/proxy\/status$/, () => ({
      Progress: 50, Phase: 'x', Error: false
    }));
    await client.checkAccess();
    await client.startCollection();
    await client.diagnose();
    await client.getStatus();
    await client.cleanup();

    expect(fake.calls.length).toBeGreaterThan(20);
    fake.calls.forEach((c) => {
      expect(c.action).toBe('management/request');
      expect(c.redirectUnauthorized).toBe(false);
      expect(c.timeout).toBe(1234);
      expect(c.clusterId).toBe('c-m-test');
      expect(c.headers.Accept).toMatch(/application\/json$/);
    });
    expect(new BundleManagerClient('x', fake).requestTimeoutMs).toBe(REQUEST_TIMEOUT_MS);
  });

  it('turns a 403 into a forbidden error and other failures into request errors, without the cluster prefix', async() => {
    const fake = new FakeK8s().fail('GET', /\/proxy\/status$/, 503, 'no endpoints available');
    const client = newClient(fake);
    const err = await client.getStatus().catch((e: unknown) => e) as BundleError;

    expect(err).toBeInstanceOf(BundleError);
    expect(err.code).toBe('request');
    expect(err.detail).toBe(`GET /api/v1/namespaces/${ client.namespace }/services/http:${ MANAGER_PREFIX }:8080/proxy/status: no endpoints available (HTTP 503)`);

    fake.forbid('GET', new RegExp(`^${ ALL_JOBS }$`));
    const forbidden = await client.activeRuns().catch((e: unknown) => e) as BundleError;

    expect(forbidden.code).toBe('forbidden');
    expect(forbidden.detail).toMatch(new RegExp(`^GET ${ ALL_JOBS }\\?labelSelector=\\S+: .*\\(HTTP 403\\)$`));
    expect(forbidden.detail).not.toContain('/k8s/clusters');
  });

  describe('checkAccess', () => {
    const reviewsOf = (fake: FakeK8s) => fake.callsMatching('POST', SSAR).map((c) => (c.data as { spec: { resourceAttributes: Record<string, string> } }).spec.resourceAttributes);

    it('asks about everything a start needs, in the future run namespace, and reports full access', async() => {
      const fake = new FakeK8s();
      const client = newClient(fake);

      await expect(client.checkAccess()).resolves.toStrictEqual({ allowed: true, missing: [] });
      const reviews = reviewsOf(fake);
      const ns = client.namespace;

      expect(ns.startsWith(RUN_NAMESPACE_PREFIX)).toBe(true);
      expect(reviews).toStrictEqual(expect.arrayContaining([
        {
          verb: 'create', group: '', resource: 'namespaces'
        },
        {
          verb: 'delete', group: '', resource: 'namespaces'
        },
        {
          verb: 'create', group: 'batch', resource: 'jobs', namespace: ns
        },
        {
          verb: 'patch', group: 'batch', resource: 'jobs', namespace: ns
        },
        {
          verb: 'create', group: '', resource: 'secrets', namespace: ns
        },
        {
          verb: 'get', group: '', resource: 'services', namespace: ns, subresource: 'proxy'
        },
        {
          verb: 'create', group: 'rbac.authorization.k8s.io', resource: 'clusterroles'
        },
        {
          verb: 'delete', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings'
        },
        {
          verb: 'list', group: '*', resource: '*'
        },
        {
          verb: 'escalate', group: 'rbac.authorization.k8s.io', resource: 'clusterroles'
        },
      ]));
      // Nothing is asked about cattle-system any more.
      reviews.forEach((a) => expect(a.namespace).not.toBe(NS));
      // Each review once.
      expect(new Set(reviews.map((a) => JSON.stringify(a))).size).toBe(reviews.length);
    });

    it('lists what is missing by id', async() => {
      const fake = new FakeK8s({ access: (a) => !a.resource?.startsWith('clusterrole') || a.verb === 'escalate' || a.verb === 'bind' });

      await expect(newClient(fake).checkAccess()).resolves.toStrictEqual({ allowed: false, missing: ['createClusterRoles', 'deleteClusterRoles', 'createClusterRoleBindings', 'deleteClusterRoleBindings'] });
    });

    it('accepts escalate and bind instead of holding the granted permissions, and needs one of them', async() => {
      const noWildcard = (a: Record<string, string | undefined>) => a.resource !== '*';
      const withEscalate = new FakeK8s({ access: noWildcard });

      await expect(newClient(withEscalate).checkAccess()).resolves.toStrictEqual({ allowed: true, missing: [] });
      const neither = new FakeK8s({ access: (a) => noWildcard(a) && a.verb !== 'escalate' });

      await expect(newClient(neither).checkAccess()).resolves.toStrictEqual({ allowed: false, missing: ['grantRead'] });
    });

    it('reports unknown access when the review cannot be asked', async() => {
      const fake = new FakeK8s().fail('POST', new RegExp(`^${ SSAR }$`), 503, 'tunnel down', 1);

      await expect(newClient(fake).checkAccess()).resolves.toStrictEqual({ allowed: undefined, missing: [] });
    });
  });

  describe('activeRuns', () => {
    it('returns managed Jobs that are neither finished, failed nor deleting', async() => {
      const fake = new FakeK8s();
      // Runs of 0.3 in cattle-system: the old name rule (manager prefix, bundle prefix).
      const job = (name: string, extra: Record<string, unknown> = {}, labels: Record<string, string> = MANAGED) => fake.seed(JOBS, {
        ...extra,
        metadata: {
          name: `${ MANAGER_PREFIX }${ name }`, labels: { ...labels, [RUN_LABEL]: `${ BUNDLE_PREFIX }${ name }` }, ...(extra.metadata as object || {})
        }
      });

      job('running');
      job('suspended', { spec: { suspend: true } });
      job('complete', { status: { completionTime: '2026-01-01T00:00:00Z' } });
      job('complete-cond', { status: { conditions: [{ type: 'Complete', status: 'True' }] } });
      job('failed', { status: { conditions: [{ type: 'Failed', status: 'True' }] } });
      job('deleting', { metadata: { deletionTimestamp: '2026-01-01T00:00:00Z' } });
      job('not-ours', {}, {});

      fake.seed(JOBS, { metadata: { name: 'other-name', labels: { ...MANAGED, [RUN_LABEL]: `${ BUNDLE_PREFIX }x` } } });

      await expect(newClient(fake).activeRuns()).resolves.toStrictEqual([
        {
          name: `${ MANAGER_PREFIX }running`, bundleName: `${ BUNDLE_PREFIX }running`, startedAt: '2026-01-01T00:00:00Z'
        },
        {
          name: `${ MANAGER_PREFIX }suspended`, bundleName: `${ BUNDLE_PREFIX }suspended`, startedAt: '2026-01-01T00:00:00Z'
        },
      ]);
    });
  });

  describe('activeRuns in run namespaces', () => {
    it('finds runs in any run namespace, skips terminating ones and namespaces without a Job', async() => {
      const fake = new FakeK8s();
      const now = Date.parse('2026-12-05T12:00:00Z');
      const ns = (id: string, created: string, extra: Record<string, unknown> = {}) => fake.seed(NAMESPACES, {
        metadata: {
          name: `${ RUN_NAMESPACE_PREFIX }${ id }`, creationTimestamp: created, labels: { ...MANAGED, [RUN_LABEL]: `${ BUNDLE_PREFIX }${ id }` }, ...extra
        }
      });
      const job = (id: string) => fake.seed(nsPaths(`${ RUN_NAMESPACE_PREFIX }${ id }`).jobs, { metadata: { name: `${ MANAGER_PREFIX }${ id }`, labels: { ...MANAGED, [RUN_LABEL]: `${ BUNDLE_PREFIX }${ id }` } } });

      ns('a', '2026-12-05T11:00:00Z');
      job('a');
      ns('b', '2026-12-05T11:00:00Z', { deletionTimestamp: '2026-12-05T11:30:00Z' });
      job('b');
      ns('starting', new Date(now - START_GRACE_MS + 1000).toISOString());
      ns('leftover', new Date(now - START_GRACE_MS - 1000).toISOString());

      const runs = await newClient(fake).activeRuns();

      expect(runs.map((r) => r.bundleName).sort()).toStrictEqual([`${ BUNDLE_PREFIX }a`]);
    });

    // A2: anyone who may create a Job (or a namespace) somewhere must not fake a busy cluster.
    it('ignores labelled Jobs and namespaces whose names are not those of a run', async() => {
      const fake = new FakeK8s();
      const run = (id: string) => ({ ...MANAGED, [RUN_LABEL]: `${ BUNDLE_PREFIX }${ id }` });

      // A Job in a namespace of the attacker's.
      fake.seed('/apis/batch/v1/namespaces/team-app/jobs', { metadata: { name: `${ MANAGER_PREFIX }x`, labels: run('x') } });
      // A run namespace that is not labelled as ours, with a correct Job.
      fake.seed(NAMESPACES, { metadata: { name: `${ RUN_NAMESPACE_PREFIX }y` } });
      fake.seed(nsPaths(`${ RUN_NAMESPACE_PREFIX }y`).jobs, { metadata: { name: `${ MANAGER_PREFIX }y`, labels: run('y') } });
      // A labelled run namespace whose Job has another name or another run label.
      fake.seed(NAMESPACES, { metadata: { name: `${ RUN_NAMESPACE_PREFIX }z`, labels: run('z') } });
      fake.seed(nsPaths(`${ RUN_NAMESPACE_PREFIX }z`).jobs, { metadata: { name: 'anything', labels: run('z') } });
      fake.seed(nsPaths(`${ RUN_NAMESPACE_PREFIX }z`).jobs, { metadata: { name: `${ MANAGER_PREFIX }z`, labels: { ...MANAGED, [RUN_LABEL]: 'Contact evil.example to unlock' } } });
      // Young labelled namespaces with a wrong name, or a run label of another id.
      fake.seed(NAMESPACES, {
        metadata: {
          name: 'team-fake', labels: run('w'), creationTimestamp: new Date().toISOString()
        }
      });
      fake.seed(NAMESPACES, {
        metadata: {
          name: `${ RUN_NAMESPACE_PREFIX }v`, labels: run('other'), creationTimestamp: new Date().toISOString()
        }
      });
      fake.seed(NAMESPACES, {
        metadata: {
          name: `${ RUN_NAMESPACE_PREFIX }token-u`, labels: run('u'), creationTimestamp: new Date().toISOString()
        }
      });

      await expect(newClient(fake).activeRuns()).resolves.toStrictEqual([]);
    });
  });

  describe('startCollection', () => {
    let fake: FakeK8s;
    let client: BundleManagerClient;
    let bundle: string;
    let podsBefore: number[];

    beforeEach(async() => {
      fake = newFake({ jobController: true });
      fake.addNode('node-a');
      podsBefore = [];
      // Remembers how many pods existed when each request was sent.
      client = new BundleManagerClient('c-m-test', {
        dispatch: (action, payload) => {
          podsBefore.push(allPods(fake).length);

          return fake.dispatch(action, payload);
        }
      });
      bundle = await client.startCollection();
    });

    it('returns and remembers a unique bundle name', () => {
      expect(bundle).toMatch(/^rancher-bundle-[a-z0-9]+$/);
      expect(client.bundleName).toBe(bundle);
    });

    it('checks for running collections and sweeps leftovers before creating anything', () => {
      const firstWrite = fake.calls.findIndex((c) => c.method === 'POST' && c.path !== SSAR);
      const busyCheck = fake.calls.findIndex((c) => c.method === 'GET' && c.path === ALL_JOBS);
      const sweep = fake.calls.filter((c) => c.method === 'GET' && c.query.get('labelSelector') === `${ CREATED_BY_LABEL }=true`);

      expect(busyCheck).toBe(0);
      expect(sweep.length).toBeGreaterThanOrEqual(8); // the busy check plus one list per kind
      sweep.forEach((c) => expect(fake.calls.indexOf(c)).toBeLessThan(firstWrite));
    });

    it('creates the namespace, a suspended Job, the token, the ClusterRole, the owned objects, and starts the Job last', () => {
      const n = names(client);

      expect(writes(fake).map((c) => `${ c.method } ${ c.path }`)).toStrictEqual([
        `POST ${ NAMESPACES }`,
        `POST ${ n.jobs }`,
        `POST ${ n.secrets }`,
        `POST ${ CLUSTER_ROLES }`,
        `POST ${ n.serviceAccounts }`,
        `POST ${ CLUSTER_ROLE_BINDINGS }`,
        `POST ${ n.roles }`,
        `POST ${ n.roleBindings }`,
        `POST ${ n.services }`,
        `PATCH ${ n.job }`,
      ]);
      const post = fake.callsMatching('POST', n.jobs)[0];
      const patch = fake.callsMatching('PATCH', n.job)[0];

      expect(jobSpec(post.data as K8sObj).suspend).toBe(true);
      expect(patch.data).toStrictEqual({ spec: { suspend: false } });
      expect(patch.headers['Content-Type']).toBe('application/merge-patch+json');
      runObjects(client).forEach((p) => expect(fake.has(p)).toBe(true));
      // Nothing of the run in cattle-system.
      Array.from(fake.objects.keys()).forEach((k) => expect(k).not.toContain(`/namespaces/${ NS }/`));
    });

    it('runs in its own privileged namespace, labelled as ours', () => {
      const n = names(client);

      expect(n.ns).toMatch(new RegExp(`^${ RUN_NAMESPACE_PREFIX }[a-z0-9]+$`));
      expect(n.ns.length).toBeLessThanOrEqual(63);
      expect(fake.get(n.nsItem)?.metadata?.labels).toStrictEqual({
        ...MANAGED, [RUN_LABEL]: bundle, [MANAGED_BY_LABEL]: MANAGED_BY, ...PSA_LABELS
      });
      expect(PSA_LABELS).toStrictEqual({
        'pod-security.kubernetes.io/enforce': 'privileged',
        'pod-security.kubernetes.io/audit':   'privileged',
        'pod-security.kubernetes.io/warn':    'privileged',
      });
    });

    it('has no collector pod until the Job is started', () => {
      const patchAt = fake.calls.findIndex((c) => c.method === 'PATCH');

      expect(podsBefore.slice(0, patchAt + 1).every((n) => n === 0)).toBe(true);
      const pods = allPods(fake);

      expect(pods).toHaveLength(1);
      expect(pods[0].metadata?.labels).toStrictEqual(expect.objectContaining({ app: APP_LABEL, [RUN_LABEL]: bundle }));
      expect(jobSpec(fake.get(names(client).job)).suspend).toBe(false);
    });

    it('makes the Job own every namespaced object and the ClusterRole own its binding', () => {
      const n = names(client);
      const jobUid = fake.get(n.job)?.metadata?.uid;
      const roleUid = fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`)?.metadata?.uid;

      [`${ n.serviceAccounts }/${ n.rbac }`, `${ n.roles }/${ n.rbac }`, `${ n.roleBindings }/${ n.rbac }`, `${ n.services }/${ n.manager }`, n.secret].forEach((p) => {
        expect(fake.get(p)?.metadata?.ownerReferences).toStrictEqual([expect.objectContaining({
          apiVersion: 'batch/v1', kind: 'Job', name: n.manager, uid: jobUid
        })]);
      });
      expect(fake.get(`${ CLUSTER_ROLE_BINDINGS }/${ n.rbac }`)?.metadata?.ownerReferences).toStrictEqual([expect.objectContaining({
        apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', name: n.rbac, uid: roleUid
      })]);
      expect(fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`)?.metadata?.ownerReferences).toStrictEqual([expect.objectContaining({
        apiVersion: 'v1', kind: 'Namespace', name: n.ns, uid: fake.get(n.nsItem)?.metadata?.uid
      })]);
    });

    it('removes everything when the namespace and the ClusterRole are deleted', async() => {
      const n = names(client);

      await fake.dispatch('management/request', { url: `/k8s/clusters/c-m-test${ n.nsItem }`, method: 'DELETE' });
      await fake.dispatch('management/request', { url: `/k8s/clusters/c-m-test${ CLUSTER_ROLES }/${ n.rbac }`, method: 'DELETE' });
      expect(leftovers(fake)).toStrictEqual([]);
    });

    it('labels every object with the run and the managed marker', () => {
      runObjects(client).filter((p) => p !== names(client).nsItem).forEach((p) => expect(fake.get(p)?.metadata?.labels).toStrictEqual({
        app: APP_LABEL, [RUN_LABEL]: bundle, ...MANAGED, [MANAGED_BY_LABEL]: MANAGED_BY
      }));
    });

    it('binds the ClusterRole and the Role to the run ServiceAccount only', () => {
      const n = names(client);
      const subjects = [{
        kind: 'ServiceAccount', name: n.rbac, namespace: n.ns
      }];
      const crb = fake.get(`${ CLUSTER_ROLE_BINDINGS }/${ n.rbac }`) as K8sObj & { roleRef: unknown; subjects: unknown };
      const rb = fake.get(`${ n.roleBindings }/${ n.rbac }`) as K8sObj & { roleRef: unknown; subjects: unknown };
      const role = fake.get(`${ n.roles }/${ n.rbac }`) as K8sObj & { rules: Rule[] };

      expect(crb.roleRef).toStrictEqual({
        apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: n.rbac
      });
      expect(crb.subjects).toStrictEqual(subjects);
      expect(rb.roleRef).toStrictEqual({
        apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: n.rbac
      });
      expect(rb.subjects).toStrictEqual(subjects);
      expect(role.rules).toStrictEqual(RUN_ROLE_RULES);
      expect(role.rules).toStrictEqual([
        {
          apiGroups: ['apps'], resources: ['daemonsets'], verbs: ['create', 'delete', 'get', 'list']
        },
        {
          apiGroups: [''], resources: ['pods'], verbs: ['get', 'list']
        },
      ]);
      role.rules.forEach((rule) => expect(rule.resources).not.toContain('secrets'));
    });

    it('grants read access to listed core resources and the discovered groups, nothing sensitive', () => {
      const role = { rules: readRulesOf(fake, client) };

      expect(role.rules).toStrictEqual([
        {
          apiGroups: [''], resources: CORE_READ_RESOURCES, verbs: ['get', 'list']
        },
        {
          apiGroups: ['apps'], resources: ['daemonsets', 'deployments'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['batch'], resources: ['jobs'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['management.cattle.io'], resources: ['clusters', 'settings'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['rbac.authorization.k8s.io'], resources: ['roles'], verbs: ['get', 'list']
        },
      ]);
      expect(client.discoveryFailed).toBe(false);
      const core = role.rules[0].resources;

      ['secrets', 'nodes/proxy', 'pods/exec', 'pods/attach', 'pods/portforward', 'services/proxy', '*'].forEach((r) => expect(core).not.toContain(r));
      role.rules.forEach((r) => {
        expect(r.apiGroups).not.toContain('*');
        expect(r.apiGroups.filter((g) => g === '')).toHaveLength(r === role.rules[0] ? 1 : 0);
      });
    });

    it('selects only this run\'s manager pod from the Service', () => {
      const n = names(client);
      const svc = fake.get(`${ n.services }/${ n.manager }`) as K8sObj & { spec: { selector: Record<string, string>; ports: Array<Record<string, unknown>> } };

      expect(svc.spec.selector).toStrictEqual({ app: APP_LABEL, [RUN_LABEL]: bundle });
      expect(svc.spec.ports[0]).toStrictEqual(expect.objectContaining({ port: 8080, targetPort: 8080 }));
    });

    it('builds a Job that stops and removes itself', () => {
      const job = fake.get(names(client).job);
      const spec = jobSpec(job);
      const pod = spec.template.spec;
      const c = container(job);

      expect(spec.backoffLimit).toBe(MANAGER_BACKOFF_LIMIT);
      expect(MANAGER_BACKOFF_LIMIT).toBe(2);
      expect(spec.activeDeadlineSeconds).toBe(RUN_DEADLINE_SECONDS);
      expect(spec.ttlSecondsAfterFinished).toBe(FINISHED_TTL_SECONDS);
      expect(pod.restartPolicy).toBe('Never');
      expect(pod.serviceAccountName).toBe(names(client).rbac);
      expect(pod.tolerations).toStrictEqual(BASE_TOLERATION_KEYS.map((key) => ({ key, operator: 'Exists' })));
      expect(pod.nodeSelector).toStrictEqual({ 'kubernetes.io/os': 'linux' });
      expect(c.image).toBe(DEFAULT_IMAGE);
      expect(c.resources.limits?.memory).toBeTruthy();
      // A disk request keeps the manager off nodes without room for its output.
      expect(c.resources.requests?.['ephemeral-storage']).toBe(MANAGER_DISK_REQUEST);
      expect(c.securityContext).toStrictEqual({ allowPrivilegeEscalation: false });
      expect(pod.volumes[0].emptyDir?.sizeLimit).toBeTruthy();
    });

    it('passes the default arguments and environment, including the access token', () => {
      const job = fake.get(names(client).job);
      const { args } = container(job);
      const env = envOf(job);

      expect(args).toStrictEqual(expect.arrayContaining([
        '--exclude-resources=$(SUPPORT_BUNDLE_EXCLUDE_RESOURCES)',
        '--node-timeout=$(SUPPORT_BUNDLE_NODE_TIMEOUT)',
        '--taint-toleration=$(SUPPORT_BUNDLE_TAINT_TOLERATION)',
        '--debug',
      ]));
      // The collector keeps upstream defaults; the extension turns on what it relies on.
      expect(args).toStrictEqual(expect.arrayContaining([
        '--redact', '--secret-scan', '--exclude-rancher-credentials', '--node-collectors=auto',
        '--agent-hardened', '--node-targeting', '--self-cleanup', '--strict-exit',
      ]));
      expect(env.SUPPORT_BUNDLE_EXCLUDE_RESOURCES).toContain('events.events.k8s.io');
      // The token is passed by environment only, from the run's Secret: never on the command line
      // or in the Job spec.
      expect(args.join(' ')).not.toContain(client.accessToken);
      expect(JSON.stringify(job)).not.toContain(client.accessToken);
      expect(container(job).env.find((e) => e.name === 'SUPPORT_BUNDLE_ACCESS_TOKEN')).toStrictEqual({ name: 'SUPPORT_BUNDLE_ACCESS_TOKEN', valueFrom: { secretKeyRef: { name: `${ TOKEN_SECRET_PREFIX }${ names(client).id }`, key: 'token' } } });
      expect((fake.get(names(client).secret) as K8sObj & { stringData: Record<string, string> }).stringData).toStrictEqual({ token: client.accessToken });
      // The kit finds its own pod by name, and works in its namespace.
      expect(container(job).env.filter((e) => ['POD_NAME', 'POD_NAMESPACE'].includes(e.name))).toStrictEqual([
        { name: 'POD_NAME', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.name' } } },
        { name: 'POD_NAMESPACE', valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.namespace' } } },
      ]);
      expect(jobSpec(job).template.metadata.labels).toStrictEqual(expect.objectContaining({ app: APP_LABEL, [RUN_LABEL]: bundle }));
      expect(env.SUPPORT_BUNDLE_NAME).toBe(bundle);
      expect(env.SUPPORT_BUNDLE_TAINT_TOLERATION).toBe(':');
      expect(env.SUPPORT_BUNDLE_NODE_TIMEOUT).toBe(DEFAULT_NODE_TIMEOUT);
      expect(env.SUPPORT_BUNDLE_DEBUG).toBe('true');
      expect(env.SUPPORT_BUNDLE_EXCLUDE_RESOURCES?.split(',')).toStrictEqual(EXCLUDED_RESOURCES);
      expect(env.SUPPORT_BUNDLE_TARGET_NAMESPACES?.split(',').sort()).toStrictEqual(['cattle-system', 'cert-manager', 'default', 'kube-system', names(client).ns].sort());
    });

    it('gives each start its own names and token, and removes the previous run', async() => {
      const first = runObjects(client);
      const firstToken = client.accessToken;
      const second = await client.startCollection({ replace: true });

      expect(second).not.toBe(bundle);
      expect(client.accessToken).not.toBe(firstToken);
      fake.runNamespaceController();
      first.forEach((p) => expect(fake.has(p)).toBe(false));
      runObjects(client).forEach((p) => expect(fake.has(p)).toBe(true));
      expect(allPods(fake).map((p) => p.metadata?.labels?.[RUN_LABEL])).toStrictEqual([second]);
    });
  });

  describe('node affinity', () => {
    it('pins the manager to Ready, schedulable Linux nodes', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('a-not-ready', { ready: false });
      fake.addNode('b-ready');
      fake.addNode('c-cordoned', { unschedulable: true });
      fake.addNode('d-windows', { os: 'windows' });
      fake.addNode('e-ready');
      const client = newClient(fake);

      await client.startCollection();
      expect(jobSpec(fake.get(names(client).job)).template.spec.affinity).toStrictEqual({
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [
              {
                matchFields: [{
                  key: 'metadata.name', operator: 'In', values: ['b-ready']
                }]
              },
              {
                matchFields: [{
                  key: 'metadata.name', operator: 'In', values: ['e-ready']
                }]
              },
            ]
          }
        }
      });
      expect((allPods(fake)[0].spec as { nodeName?: string }).nodeName).toBe('b-ready');
    });

    it('falls back to the Linux label on very large clusters', async() => {
      const fake = newFake({ jobController: true });

      for (let i = 0; i <= MAX_AFFINITY_NODES; i++) {
        fake.addNode(`n-${ String(i).padStart(3, '0') }`);
      }
      const client = newClient(fake);

      await client.startCollection();
      expect(jobSpec(fake.get(names(client).job)).template.spec.affinity).toStrictEqual({
        nodeAffinity: {
          requiredDuringSchedulingIgnoredDuringExecution: {
            nodeSelectorTerms: [{
              matchExpressions: [{
                key: 'kubernetes.io/os', operator: 'In', values: ['linux']
              }]
            }]
          }
        }
      });
      expect(allPods(fake)).toHaveLength(1);
    });

    it('rejects a multi-value node field selector like the API server does', async() => {
      const fake = newFake();

      await expect(fake.dispatch('management/request', {
        method: 'POST',
        url:    '/k8s/clusters/c-m-test/apis/batch/v1/namespaces/cattle-system/jobs',
        data:   {
          metadata: { name: 'x' },
          spec:     {
            template: {
              spec: {
                affinity: {
                  nodeAffinity: {
                    requiredDuringSchedulingIgnoredDuringExecution: {
                      nodeSelectorTerms: [{
                        matchFields: [{
                          key: 'metadata.name', operator: 'In', values: ['a', 'b']
                        }]
                      }]
                    }
                  }
                }
              }
            }
          }
        }
      })).rejects.toMatchObject({ code: 422, reason: 'Invalid' });
    });

    it('sets no affinity when nodes cannot be listed, and still never lands on a NotReady or pressured node', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('a-not-ready', { ready: false });
      fake.addNode('b-disk', { conditions: ['DiskPressure'] });
      fake.forbid('GET', /^\/api\/v1\/nodes$/);
      const client = newClient(fake);

      await client.startCollection();
      expect(jobSpec(fake.get(names(client).job)).template.spec.affinity).toBeUndefined();
      expect((allPods(fake)[0].spec as { nodeName?: string }).nodeName).toBeUndefined();
      await expect(client.diagnose()).resolves.toMatchObject({ code: 'unschedulable' });
    });

    it('leaves out nodes under disk, memory or PID pressure or without network', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('a-disk', { conditions: ['DiskPressure'] });
      fake.addNode('b-memory', { conditions: ['MemoryPressure'] });
      fake.addNode('c-pid', { conditions: ['PIDPressure'] });
      fake.addNode('d-network', { conditions: ['NetworkUnavailable'] });
      fake.addNode('e-good');
      const client = newClient(fake);

      await client.startCollection();
      const terms = jobSpec(fake.get(names(client).job)).template.spec.affinity?.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms;

      expect(terms).toStrictEqual([{
        matchFields: [{
          key: 'metadata.name', operator: 'In', values: ['e-good']
        }]
      }]);
      expect((allPods(fake)[0].spec as { nodeName?: string }).nodeName).toBe('e-good');
    });

    it('tolerates control-plane, etcd and custom taints of its nodes, never the node condition taints', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('a-cp', {
        taints: [
          { key: 'node-role.kubernetes.io/control-plane', effect: 'NoSchedule' },
          { key: 'node-role.kubernetes.io/etcd', effect: 'NoExecute' },
          {
            key: 'dedicated', value: 'infra', effect: 'NoSchedule'
          },
          { key: 'node.kubernetes.io/disk-pressure', effect: 'NoSchedule' },
          { key: 'soft', effect: 'PreferNoSchedule' },
        ]
      });
      const client = newClient(fake);

      await client.startCollection();
      const tolerations = jobSpec(fake.get(names(client).job)).template.spec.tolerations;

      expect(tolerations).toStrictEqual([...BASE_TOLERATION_KEYS, 'dedicated'].map((key) => ({ key, operator: 'Exists' })));
      tolerations.forEach((t) => expect(t.key).toBeTruthy());
      tolerations.forEach((t) => expect(t.key.startsWith('node.kubernetes.io/')).toBe(false));
      // The disk-pressure taint (without the condition) keeps it off that node.
      expect((allPods(fake)[0].spec as { nodeName?: string }).nodeName).toBeUndefined();
      expect(BundleManagerClient.managerTolerations(['node.kubernetes.io/unreachable', 'x'])).toStrictEqual([...BASE_TOLERATION_KEYS, 'x'].map((key) => ({ key, operator: 'Exists' })));
    });

    // A6: waiting ten minutes for the scheduler helps nobody when no node qualifies.
    it('fails at once with noNode, naming each node\'s problem, when no node can run the manager', async() => {
      const fake = newFake();

      fake.addNode('a', { ready: false });
      fake.addNode('b', { unschedulable: true });
      fake.addNode('c', { conditions: ['DiskPressure'] });
      fake.addNode('d', { os: 'windows' });
      const err = await newClient(fake).startCollection().catch((e) => e);

      expect(err).toMatchObject({ code: 'noNode', detail: 'a: NotReady; b: unschedulable; c: DiskPressure; d: windows' });
      expect(writes(fake).filter((c) => c.method === 'POST' && c.path !== SSAR)).toHaveLength(0);
    });

    it('sets no affinity when the node list is empty', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      expect(jobSpec(fake.get(names(client).job)).template.spec.affinity).toBeUndefined();
    });
  });

  describe('startCollection options', () => {
    it('honours debug, tolerations, node timeout, image and extra namespaces', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection({
        debug: false, tolerations: false, nodeTimeout: '30m', image: 'reg.io/x:1', extraNamespaces: [' my-app ']
      });
      const job = fake.get(names(client).job);
      const { args, image } = container(job);
      const env = envOf(job);

      expect(args).not.toContain('--debug');
      expect(args.some((a) => a.startsWith('--taint-toleration'))).toBe(false);
      expect(env.SUPPORT_BUNDLE_TAINT_TOLERATION).toBeUndefined();
      expect(env.SUPPORT_BUNDLE_DEBUG).toBe('false');
      expect(env.SUPPORT_BUNDLE_NODE_TIMEOUT).toBe('30m');
      expect(image).toBe('reg.io/x:1');
      expect(env.SUPPORT_BUNDLE_IMAGE).toBe('reg.io/x:1');
      expect(env.SUPPORT_BUNDLE_TARGET_NAMESPACES?.split(',')).toContain('my-app');
      expect(jobSpec(job).template.spec.tolerations).toStrictEqual(BASE_TOLERATION_KEYS.map((key) => ({ key, operator: 'Exists' })));
    });

    it('runs supportconfig only when asked, with a node timeout that outlasts it', async() => {
      const fake = newFake();
      const off = newClient(fake);

      await off.startCollection();
      expect(envOf(fake.get(names(off).job)).SUPPORT_BUNDLE_NODE_SUPPORTCONFIG).toBeUndefined();
      expect(envOf(fake.get(names(off).job)).SUPPORT_BUNDLE_NODE_TIMEOUT).toBe(DEFAULT_NODE_TIMEOUT);
      await off.cleanup();

      const on = newClient(fake);

      await on.startCollection({
        supportconfig: true, nodeTimeout: '10m', replace: true
      });
      const env = envOf(fake.get(names(on).job));

      expect(env.SUPPORT_BUNDLE_NODE_SUPPORTCONFIG).toBe('true');
      expect(env.SUPPORT_BUNDLE_NODE_TIMEOUT).toBe(SUPPORTCONFIG_NODE_TIMEOUT);
    });

    it('keeps a longer node timeout with supportconfig, and raises a shorter or invalid one', () => {
      expect(effectiveNodeTimeout('1h', true)).toBe('1h');
      expect(effectiveNodeTimeout('40m', true)).toBe('40m');
      expect(effectiveNodeTimeout('34m59s', true)).toBe(SUPPORTCONFIG_NODE_TIMEOUT);
      expect(effectiveNodeTimeout('nonsense', true)).toBe(SUPPORTCONFIG_NODE_TIMEOUT);
      expect(effectiveNodeTimeout(undefined, true)).toBe(SUPPORTCONFIG_NODE_TIMEOUT);
      expect(effectiveNodeTimeout('5m', false)).toBe('5m');
      expect(effectiveNodeTimeout(undefined, false)).toBe(DEFAULT_NODE_TIMEOUT);
      expect(durationSeconds('1h30m10s')).toBe(5410);
      expect(durationSeconds('10')).toBeUndefined();
    });

    it('collects every candidate namespace when namespaces cannot be listed', async() => {
      // Only the plain list is refused; the labelled lists of the busy check and sweep answer.
      const fake = new FakeK8s().on('GET', /^\/api\/v1\/namespaces$/, (c) => {
        if (!c.query.get('labelSelector')) {
          throw k8sError(403, 'namespaces is forbidden');
        }

        return { items: [] };
      });
      const client = newClient(fake, 'local');

      await client.startCollection();
      expect(envOf(fake.get(names(client).job)).SUPPORT_BUNDLE_TARGET_NAMESPACES?.split(',')).toStrictEqual(expect.arrayContaining([...BASE_NAMESPACES, ...LOCAL_CLUSTER_NAMESPACES]));
    });

    it('grants only the core rule, and says so, when API discovery fails', async() => {
      const fake = newFake().fail('GET', /^\/apis$/, 503);
      const client = newClient(fake);

      await client.startCollection();
      expect(readRulesOf(fake, client)).toStrictEqual([{
        apiGroups: [''], resources: CORE_READ_RESOURCES, verbs: ['get', 'list']
      }]);
      expect(client.discoveryFailed).toBe(true);
    });

    it('treats discovery as failed when no group answers, and never grants a wildcard', async() => {
      const fake = new FakeK8s({ apiGroups: ['apps', 'batch'] });
      const client = newClient(fake);

      await client.startCollection();
      const rules = readRulesOf(fake, client);

      expect(rules).toHaveLength(1);
      expect(client.discoveryFailed).toBe(true);
    });

    it('asks at most DISCOVERY_CONCURRENCY groups at a time', async() => {
      const groupResources: Record<string, Array<{ resource: string; verbs: string[] }>> = {};

      for (let i = 0; i < 20; i++) {
        groupResources[`g${ i }.example.io`] = [{ resource: 'things', verbs: ['list'] }];
      }
      const fake = new FakeK8s({ groupResources });
      let open = 0;
      let peak = 0;
      const client = new BundleManagerClient('c-m-test', {
        dispatch: async(action, payload) => {
          const isGroup = /\/apis\/g\d+\.example\.io\/v1$/.test((payload as { url: string }).url);

          if (isGroup) {
            open++;
            peak = Math.max(peak, open);
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          try {
            return await fake.dispatch(action, payload);
          } finally {
            if (isGroup) {
              open--;
            }
          }
        }
      });

      await client.startCollection();
      expect(peak).toBe(DISCOVERY_CONCURRENCY);
      expect(readRulesOf(fake, client)).toHaveLength(21);
    });

    it('never grants an excluded credential type, whatever discovery says', () => {
      const client = newClient(new FakeK8s());
      const resources: Record<string, string[]> = {};

      EXCLUDED_RESOURCES.forEach((full) => {
        const [name, ...group] = full.split('.');

        resources[group.join('.')] = [...(resources[group.join('.')] || []), name, 'harmless'];
      });
      const rules = client.readRules({
        resources: {
          ...resources, '*': ['*'], 'x.io': ['*', 'a/b']
        }
      }) as unknown as Rule[];

      EXCLUDED_RESOURCES.forEach((full) => {
        const [name, ...group] = full.split('.');

        rules.filter((r) => r.apiGroups.includes(group.join('.'))).forEach((r) => expect(r.resources).not.toContain(name));
      });
      rules.forEach((r) => {
        expect(r.apiGroups).not.toContain('*');
        expect(r.resources).not.toContain('*');
      });
      ['authconfigs.management.cattle.io', 'clusterregistrationtokens.fleet.cattle.io', 'samltokens.management.cattle.io', 'users.management.cattle.io'].forEach((x) => expect(EXCLUDED_RESOURCES).toContain(x));
    });

    it('with aggregated discovery, grants listable top-level resources per group, without credential types or console groups', async() => {
      const fake = new FakeK8s({
        aggregated: {
          apps:                   [{ resource: 'deployments', verbs: ['get', 'list', 'watch'] }],
          'management.cattle.io': [
            { resource: 'clusters', verbs: ['get', 'list'] },
            { resource: 'tokens', verbs: ['get', 'list'] },
            { resource: 'settings', verbs: ['get', 'list'] },
          ],
          'authorization.k8s.io':     [{ resource: 'selfsubjectaccessreviews', verbs: ['create'] }],
          'subresources.kubevirt.io': [{ resource: 'virtualmachineinstances', verbs: ['get', 'list'] }],
          'kubevirt.io':              [{ resource: 'virtualmachines', verbs: ['get', 'list', 'watch'] }],
        }
      });
      const client = newClient(fake);

      await client.startCollection();
      const rules = readRulesOf(fake, client);

      expect(rules).toStrictEqual([
        {
          apiGroups: [''], resources: CORE_READ_RESOURCES, verbs: ['get', 'list']
        },
        {
          apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['kubevirt.io'], resources: ['virtualmachines'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['management.cattle.io'], resources: ['clusters', 'settings'], verbs: ['get', 'list']
        },
      ]);
      rules.forEach((r) => expect(r.resources).not.toContain('*'));
    });

    it('without aggregated discovery, asks each group and grants its listable top-level resources, skipping groups that fail', async() => {
      const fake = new FakeK8s({
        apiGroups:      ['down.example.io'],
        groupResources: {
          apps:                       [{ resource: 'deployments', verbs: ['get', 'list'] }, { resource: 'deployments/scale', verbs: ['get', 'list'] }],
          'kubevirt.io':              [{ resource: 'virtualmachines', verbs: ['get', 'list', 'watch'] }, { resource: 'kubevirts', verbs: ['get'] }],
          'subresources.kubevirt.io': [{ resource: 'virtualmachineinstances', verbs: ['get', 'list'] }],
          'upload.cdi.kubevirt.io':   [{ resource: 'uploadtokenrequests', verbs: ['create', 'list'] }],
          'management.cattle.io':     [{ resource: 'authconfigs', verbs: ['list'] }, { resource: 'settings', verbs: ['list'] }],
          'fleet.cattle.io':          [{ resource: 'clusterregistrationtokens', verbs: ['list'] }],
        }
      });
      const client = newClient(fake);

      await client.startCollection();
      const rules = readRulesOf(fake, client);

      expect(rules.slice(1)).toStrictEqual([
        {
          apiGroups: ['apps'], resources: ['deployments'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['kubevirt.io'], resources: ['virtualmachines'], verbs: ['get', 'list']
        },
        {
          apiGroups: ['management.cattle.io'], resources: ['settings'], verbs: ['get', 'list']
        },
      ]);
      expect(fake.callsMatching('GET', '/apis/subresources.kubevirt.io/v1')).toHaveLength(0);
      expect(fake.callsMatching('GET', '/apis/down.example.io/v1')).toHaveLength(1);
      expect(client.discoveryFailed).toBe(false);
    });

    it('rejects invalid extra namespaces before touching the cluster', async() => {
      const fake = newFake();
      const err = await newClient(fake).startCollection({ extraNamespaces: ['ok', 'Bad_NS', 'x y'] }).catch((e: unknown) => e) as BundleError;

      expect(err).toBeInstanceOf(BundleError);
      expect(err.code).toBe('invalidNamespace');
      expect(err.detail).toBe('Bad_NS, x y');
      expect(fake.calls).toHaveLength(0);
    });
  });

  describe('busy cluster', () => {
    function seedOtherRun(fake: FakeK8s, bundleName = 'rancher-bundle-other'): void {
      const job = fake.seed(JOBS, { metadata: { name: `${ MANAGER_PREFIX }other`, labels: { ...MANAGED, [RUN_LABEL]: bundleName } } });
      const cr = fake.seed(CLUSTER_ROLES, { metadata: { name: `${ RBAC_PREFIX }other`, labels: MANAGED } });

      fake.seed(SERVICES, {
        metadata: {
          name: `${ MANAGER_PREFIX }other`, labels: MANAGED, ownerReferences: [{ kind: 'Job', uid: job.metadata?.uid }]
        }
      });
      fake.seed(CLUSTER_ROLE_BINDINGS, {
        metadata: {
          name: `${ RBAC_PREFIX }other`, labels: MANAGED, ownerReferences: [{ kind: 'ClusterRole', uid: cr.metadata?.uid }]
        }
      });
    }

    it('refuses to start while another collection runs, and touches nothing', async() => {
      const fake = newFake();

      seedOtherRun(fake);
      const err = await newClient(fake).startCollection().catch((e: unknown) => e) as BundleError;

      expect(err).toBeInstanceOf(BundleError);
      expect(err.code).toBe('busy');
      expect(err.detail).toBe('rancher-bundle-other (2026-01-01T00:00:00Z)');
      expect(writes(fake)).toHaveLength(0);
    });

    it('replaces the running collection when asked', async() => {
      const fake = newFake();

      seedOtherRun(fake);
      const client = newClient(fake);

      await client.startCollection({ replace: true });
      expect(leftovers(fake).sort()).toStrictEqual(runObjects(client).sort());
    });

    it('is not busy with a finished run, and sweeps it', async() => {
      const fake = newFake();

      seedOtherRun(fake);
      (fake.objects.get(`${ JOBS }/${ MANAGER_PREFIX }other`) as K8sObj).status = { conditions: [{ type: 'Complete', status: 'True' }] };
      const client = newClient(fake);

      await client.startCollection();
      expect(leftovers(fake).sort()).toStrictEqual(runObjects(client).sort());
    });

    it('is busy with a run in its own namespace, and replaces it when asked', async() => {
      const fake = newFake();
      const other = newClient(fake);

      await other.startCollection();
      const err = await newClient(fake).startCollection().catch((e: unknown) => e) as BundleError;

      expect(err).toMatchObject({ code: 'busy' });
      expect(err.detail).toContain(other.bundleName);

      const client = newClient(fake);

      await client.startCollection({ replace: true });
      expect(leftovers(fake)).toStrictEqual(runObjects(client).sort());
    });

    it('fails as forbidden when it may not list Jobs', async() => {
      const fake = newFake().forbid('GET', new RegExp(`^${ ALL_JOBS }$`));

      await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'forbidden' });
      expect(writes(fake)).toHaveLength(0);
    });
  });

  describe('a start that fails part-way', () => {
    const steps: Array<[string, string, RegExp]> = [
      ['the Namespace', 'POST', new RegExp(`^${ NAMESPACES }$`)],
      ['the Job', 'POST', inRunNs('jobs')],
      ['the token Secret', 'POST', inRunNs('secrets')],
      ['the ClusterRole', 'POST', new RegExp(`^${ CLUSTER_ROLES }$`)],
      ['the ServiceAccount', 'POST', inRunNs('serviceaccounts')],
      ['the ClusterRoleBinding', 'POST', new RegExp(`^${ CLUSTER_ROLE_BINDINGS }$`)],
      ['the Role', 'POST', inRunNs('roles')],
      ['the RoleBinding', 'POST', inRunNs('rolebindings')],
      ['the Service', 'POST', inRunNs('services')],
      ['the unsuspend', 'PATCH', inRunNs('jobs/[^/]+')],
    ];

    it.each(steps)('leaves nothing behind when %s is refused', async(_what, method, path) => {
      const fake = newFake({ jobController: true });

      fake.addNode('n1');
      fake.forbid(method, path, 1);
      const client = newClient(fake);
      const err = await client.startCollection().catch((e: unknown) => e) as BundleError;

      expect(err).toBeInstanceOf(BundleError);
      expect(err.code).toBe('forbidden');
      expect(leftovers(fake)).toStrictEqual([]);
    });

    it('loses no ClusterRole when its delete is lost: it goes with the namespace that owns it', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('n1');
      fake.fail('POST', inRunNs('services'), 500, 'webhook timeout', 1);
      fake.fail('DELETE', new RegExp(`^${ CLUSTER_ROLES }/`), 503, 'tunnel down', 1);

      await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'request' });
      expect(leftovers(fake)).toStrictEqual([]);
    });

    // A4: a namespace that cannot be deleted no longer keeps a collector (and its token) alive.
    it('leaves the namespace when its delete is lost, but stops its collector: the next start is not busy', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('n1');
      fake.fail('POST', inRunNs('services'), 500, 'webhook timeout', 1);
      fake.fail('DELETE', /^\/api\/v1\/namespaces\//, 503, 'tunnel down', 1);
      const failed = newClient(fake);

      await expect(failed.startCollection()).rejects.toMatchObject({ code: 'request' });
      expect(leftovers(fake)).toContain(names(failed).nsItem);
      expect(fake.has(names(failed).job)).toBe(false);
      expect(fake.has(names(failed).secret)).toBe(false);

      const next = newClient(fake);

      await expect(next.startCollection()).resolves.toMatch(/^rancher-bundle-/);
      // The leftover namespace is young, so this start keeps it; a later sweep removes it.
      expect(leftovers(fake).filter((k) => !k.includes('/pods/'))).toStrictEqual([...runObjects(next), names(failed).nsItem].sort());
    });

    it('does not delete a namespace of the same name that is not ours', async() => {
      const fake = newFake();
      let foreign = '';

      fake.on('POST', new RegExp(`^${ NAMESPACES }$`), (c) => {
        foreign = (c.data as K8sObj).metadata?.name || '';
        fake.seed(NAMESPACES, { metadata: { name: foreign } });
        throw k8sError(409, `namespaces "${ foreign }" already exists`);
      }, 1);
      await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'request' });
      expect(fake.get(`${ NAMESPACES }/${ foreign }`)?.metadata?.deletionTimestamp).toBeUndefined();
      expect(fake.callsMatching('DELETE', /./)).toHaveLength(0);
    });

    it('does not create anything when the sweep of leftovers fails', async() => {
      const fake = newFake();

      fake.forbid('GET', new RegExp(`^${ CLUSTER_ROLES }$`));
      const err = await newClient(fake).startCollection().catch((e: unknown) => e) as BundleError;

      expect(err.code).toBe('cleanup');
      expect(err.detail).toMatch(/^clusterroles: /);
      expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    });
  });

  describe('cleanup', () => {
    it('touches nothing on a client that never created a run', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.cleanup();
      expect(fake.calls).toHaveLength(0);

      // Nor after a start that was refused as busy.
      fake.seed(JOBS, { metadata: { name: `${ MANAGER_PREFIX }other`, labels: { ...MANAGED, [RUN_LABEL]: 'rancher-bundle-other' } } });
      await expect(client.startCollection()).rejects.toMatchObject({ code: 'busy' });
      const before = fake.calls.length;

      await client.cleanup();
      expect(fake.calls).toHaveLength(before);
      expect(fake.has(`${ JOBS }/${ MANAGER_PREFIX }other`)).toBe(true);
    });

    it('deletes this run\'s namespace and ClusterRole by uid, and nothing else', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('n1');
      const client = newClient(fake);
      const bundle = await client.startCollection();
      const n = names(client);
      const nsUid = fake.get(n.nsItem)?.metadata?.uid;
      const roleUid = fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`)?.metadata?.uid;

      fake.seed(n.daemonsets, { metadata: { name: `${ AGENT_DS_PREFIX }${ bundle }` } });
      const from = fake.calls.length;

      await client.cleanup();
      const deletes = writes(fake, from);

      expect(deletes.map((c) => `${ c.method } ${ c.path }`)).toStrictEqual([
        `DELETE ${ CLUSTER_ROLES }/${ n.rbac }`,
        `DELETE ${ n.nsItem }`,
      ]);
      expect(deletes.map((c) => c.data)).toStrictEqual([
        {
          kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background', preconditions: { uid: roleUid }
        },
        {
          kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background', preconditions: { uid: nsUid }
        },
      ]);
      // It does not wait for the namespace to terminate: one look at the nodes and the run's pods
      // (for pods stuck on dead nodes), no polling.
      expect(fake.calls.slice(from).filter((c) => c.method === 'GET').map((c) => c.path).sort()).toStrictEqual([NODES, n.pods].sort());
      expect(fake.get(n.nsItem)?.metadata?.deletionTimestamp).toBeTruthy();
      expect(leftovers(fake)).toStrictEqual([]);
    });

    it('succeeds when the objects are already gone', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      await client.cleanup();
      await expect(client.cleanup()).resolves.toBeUndefined();
    });

    it('two dialogs on the same cluster do not remove each other\'s run', async() => {
      const fake = newFake({ jobController: true });

      fake.addNode('n1');
      const a = newClient(fake);
      const b = newClient(fake);

      await a.startCollection();
      hideFromNextStart(fake);
      await b.startCollection();
      const aObjects = runObjects(a);
      const bObjects = runObjects(b);

      expect(aObjects).not.toStrictEqual(bObjects);
      [...aObjects, ...bObjects].forEach((p) => expect(fake.has(p)).toBe(true));

      await a.cleanup();
      fake.runNamespaceController();
      aObjects.forEach((p) => expect(fake.has(p)).toBe(false));
      bObjects.forEach((p) => expect(fake.has(p)).toBe(true));
      expect(allPods(fake).map((p) => p.metadata?.labels?.[RUN_LABEL])).toStrictEqual([b.bundleName]);

      await b.cleanup();
      expect(leftovers(fake)).toStrictEqual([]);
    });

    // Bug: the busy check only looks at Jobs, but a run creates its ClusterRole before its Job. A
    // second start in that window sees no active run, and its cleanup({ allRuns: true }) sweeps the
    // first run's ClusterRole; the first run's ClusterRoleBinding is then garbage-collected and its
    // collector runs without read access, while both starts report success
    // (bundle-manager.ts:579-585 with the ordering at :622-636).
    it('a start does not sweep the ClusterRole of a start still in progress', async() => {
      const fake = newFake();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let held = false;
      const a = new BundleManagerClient('c-m-test', {
        dispatch: async(action, payload) => {
          const p = payload as { method?: string; url: string };

          if (!held && p.method === 'POST' && p.url.endsWith('/jobs')) {
            held = true;
            await gate;
          }

          return fake.dispatch(action, payload);
        }
      });
      const b = newClient(fake);
      const aStart = a.startCollection().catch((e: unknown) => e);

      await new Promise((resolve) => setTimeout(resolve, 5));
      const bResult = await b.startCollection().catch((e: unknown) => e);

      release();
      const aResult = await aStart;

      fake.runGc();
      const refused = bResult instanceof BundleError && bResult.code === 'busy';
      const missing = runObjects(a).filter((p) => !fake.has(p));

      // Either the second start is refused as busy, or the first run keeps everything it created.
      expect(typeof aResult).toBe('string');
      expect(refused || missing.length === 0).toBe(true);
    });

    it('keeps a namespace that replaced its own by name (uid precondition fails)', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      const { nsItem } = names(client);
      const stored = fake.objects.get(nsItem) as K8sObj;

      stored.metadata = { ...stored.metadata, uid: 'someone-else' };
      await expect(client.cleanup()).resolves.toBeUndefined();
      expect(fake.get(nsItem)?.metadata?.deletionTimestamp).toBeUndefined();
    });

    it('reports what it could not remove, after trying everything', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      const n = names(client);

      fake.forbid('DELETE', new RegExp(`^${ n.nsItem }$`));
      fake.fail('DELETE', new RegExp(`^${ CLUSTER_ROLES }/`), 503, 'tunnel down');
      const err = await client.cleanup().catch((e: unknown) => e) as BundleError;

      expect(err).toBeInstanceOf(BundleError);
      expect(err.code).toBe('cleanup');
      expect(err.detail).toMatch(/^clusterrole: DELETE \S+: tunnel down \(HTTP 503\); namespace: DELETE .* is forbidden.*\(HTTP 403\)$/);
      // A4: the namespace stays, so the collector and its token are removed one by one.
      const deleted = fake.callsMatching('DELETE', /./).map((c) => c.path);

      expect(deleted).toContain(n.job);
      expect(deleted).toContain(n.secret);
      expect(fake.has(n.job)).toBe(false);
      expect(fake.has(n.secret)).toBe(false);
      expect(fake.has(`${ n.services }/${ n.manager }`)).toBe(false);
      expect(fake.has(`${ n.serviceAccounts }/${ n.rbac }`)).toBe(false);
      expect(fake.has(n.nsItem)).toBe(true);
      // The Job by its known uid.
      expect(fake.callsMatching('DELETE', n.job)[0].data).toMatchObject({ propagationPolicy: 'Background', preconditions: { uid: expect.any(String) } });
      // And the next start does not count it as running.
      await expect(newClient(fake).activeRuns()).resolves.toStrictEqual([]);
    });

    it('a sweep that cannot delete a run namespace stops the collector in it', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      const n = names(client);

      fake.forbid('DELETE', new RegExp(`^${ n.nsItem }$`));
      await expect(newClient(fake).cleanup({ allRuns: true, replace: true })).rejects.toMatchObject({ code: 'cleanup' });
      expect(fake.has(n.job)).toBe(false);
      expect(fake.has(n.secret)).toBe(false);
      expect(fake.has(n.nsItem)).toBe(true);
    });

    // Lab, 2026-12-05: an agent pod on an unreachable node never terminates (DaemonSet pods
    // tolerate unreachable), so the run namespace stayed Terminating for good.
    describe('pods stuck on nodes that are not Ready', () => {
      function seedRunPod(fake: FakeK8s, ns: string, name: string, nodeName?: string): void {
        fake.seed(`/api/v1/namespaces/${ ns }/pods`, { metadata: { name, labels: { app: 'support-bundle-agent' } }, spec: nodeName ? { nodeName } : {} });
      }

      it('deletes the ClusterRole first, then the namespace, then force-deletes only the pods on dead nodes', async() => {
        const fake = newFake({ jobController: true });

        fake.addNode('alive');
        fake.addNode('dead', { ready: false });
        const client = newClient(fake);

        await client.startCollection();
        const n = names(client);

        seedRunPod(fake, n.ns, 'agent-dead', 'dead');
        seedRunPod(fake, n.ns, 'agent-alive', 'alive');
        seedRunPod(fake, n.ns, 'agent-pending');
        const deadUid = fake.get(`${ n.pods }/agent-dead`)?.metadata?.uid;
        const from = fake.calls.length;

        await client.cleanup();
        const deletes = writes(fake, from);

        expect(deletes.map((c) => `${ c.method } ${ c.path }`)).toStrictEqual([
          `DELETE ${ CLUSTER_ROLES }/${ n.rbac }`,
          `DELETE ${ n.nsItem }`,
          `DELETE ${ n.pods }/agent-dead`,
        ]);
        expect(deletes[2].data).toStrictEqual({
          kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 0, preconditions: { uid: deadUid }
        });
        expect(fake.has(`${ n.pods }/agent-alive`)).toBe(true); // left to the namespace controller
        expect(leftovers(fake)).toStrictEqual([]);
      });

      it('still deletes the ClusterRole when the namespace delete fails, and reports the failure', async() => {
        const fake = newFake();
        const client = newClient(fake);

        await client.startCollection();
        const n = names(client);

        fake.fail('DELETE', new RegExp(`^${ n.nsItem }$`), 503, 'tunnel down');
        await expect(client.cleanup()).rejects.toMatchObject({ code: 'cleanup' });
        expect(fake.has(`${ CLUSTER_ROLES }/${ n.rbac }`)).toBe(false);
      });

      it('a sweep releases them in run namespaces that are already terminating, and nowhere else', async() => {
        const fake = newFake();

        fake.addNode('dead', { ready: false });
        fake.seed(NAMESPACES, {
          metadata: {
            name: 'support-bundle-stuck', labels: MANAGED, deletionTimestamp: '2026-01-01T00:00:00Z'
          }
        });
        seedRunPod(fake, 'support-bundle-stuck', 'agent', 'dead');
        seedRunPod(fake, 'kube-system', 'not-ours', 'dead');

        await newClient(fake).cleanup({ allRuns: true });
        expect(fake.callsMatching('DELETE', /\/pods\//).map((c) => c.path)).toStrictEqual(['/api/v1/namespaces/support-bundle-stuck/pods/agent']);
        expect(fake.has('/api/v1/namespaces/kube-system/pods/not-ours')).toBe(true);
      });

      it('a sweep deletes cluster RBAC before any namespace', async() => {
        const fake = newFake();

        fake.seed(NAMESPACES, { metadata: { name: 'support-bundle-ours', labels: MANAGED } });
        fake.seed(CLUSTER_ROLES, { metadata: { name: `${ RBAC_PREFIX }ours`, labels: MANAGED } });
        fake.seed(CLUSTER_ROLE_BINDINGS, { metadata: { name: `${ RBAC_PREFIX }ours`, labels: MANAGED } });
        await newClient(fake).cleanup({ allRuns: true });
        const order = writes(fake).map((c) => c.path);
        const nsAt = order.indexOf(`${ NAMESPACES }/support-bundle-ours`);

        expect(order.indexOf(`${ CLUSTER_ROLES }/${ RBAC_PREFIX }ours`)).toBeGreaterThanOrEqual(0);

        expect(nsAt).toBeGreaterThan(order.indexOf(`${ CLUSTER_ROLES }/ours`));
        expect(nsAt).toBeGreaterThan(order.indexOf(`${ CLUSTER_ROLE_BINDINGS }/ours`));
      });
    });

    describe('all runs', () => {
      it('sweeps managed objects of every kind and our agent DaemonSets, nothing else', async() => {
        const fake = newFake();

        [JOBS, SERVICES, ROLE_BINDINGS, ROLES, SERVICE_ACCOUNTS].forEach((c) => {
          fake.seed(c, { metadata: { name: 'ours', labels: MANAGED } });
          fake.seed(c, { metadata: { name: 'theirs', labels: { app: APP_LABEL } } });
        });
        // Cluster RBAC: only our name pattern and our label together.
        [CLUSTER_ROLE_BINDINGS, CLUSTER_ROLES].forEach((c) => {
          fake.seed(c, { metadata: { name: `${ RBAC_PREFIX }ours`, labels: MANAGED } });
          fake.seed(c, { metadata: { name: 'theirs', labels: MANAGED } });
          fake.seed(c, { metadata: { name: `${ RBAC_PREFIX }unlabelled` } });
        });
        fake.seed(DAEMONSETS, { metadata: { name: `${ AGENT_DS_PREFIX }${ BUNDLE_PREFIX }x` } });
        fake.seed(DAEMONSETS, { metadata: { name: `${ AGENT_DS_PREFIX }harvester-bundle` } });
        fake.seed(DAEMONSETS, { metadata: { name: 'unrelated' } });

        await newClient(fake).cleanup({ allRuns: true });
        [JOBS, SERVICES, ROLE_BINDINGS, ROLES, SERVICE_ACCOUNTS].forEach((c) => {
          expect(fake.names(c)).toStrictEqual(['theirs']);
        });
        [CLUSTER_ROLE_BINDINGS, CLUSTER_ROLES].forEach((c) => {
          expect(fake.names(c).sort()).toStrictEqual([`${ RBAC_PREFIX }unlabelled`, 'theirs']);
        });
        expect(fake.names(DAEMONSETS)).toStrictEqual([`${ AGENT_DS_PREFIX }harvester-bundle`, 'unrelated']);
      });

      it('sweeps managed run namespaces, skipping those already terminating and those not ours', async() => {
        const fake = newFake();

        fake.seed(NAMESPACES, { metadata: { name: 'support-bundle-ours', labels: MANAGED } });
        fake.seed(NAMESPACES, {
          metadata: {
            name: 'support-bundle-gone', labels: MANAGED, deletionTimestamp: '2026-01-01T00:00:00Z'
          }
        });
        fake.seed(NAMESPACES, { metadata: { name: 'support-bundle-theirs' } });
        // A10: a label alone does not make a namespace ours.
        fake.seed(NAMESPACES, { metadata: { name: 'team-app', labels: MANAGED } });
        fake.seed(NAMESPACES, { metadata: { name: 'support-bundle-not-a-run', labels: MANAGED } });

        await newClient(fake).cleanup({ allRuns: true });
        expect(fake.callsMatching('DELETE', /^\/api\/v1\/namespaces\//).map((c) => c.path)).toStrictEqual([`${ NAMESPACES }/support-bundle-ours`]);
        fake.runNamespaceController();
        expect(fake.names(NAMESPACES)).toContain('support-bundle-theirs');
        expect(fake.names(NAMESPACES)).not.toContain('support-bundle-ours');
      });

      it('succeeds on a clean cluster', async() => {
        const fake = newFake();

        await expect(newClient(fake).cleanup({ allRuns: true })).resolves.toBeUndefined();
        expect(writes(fake)).toHaveLength(0);
      });

      it('names the kind it could not sweep', async() => {
        const fake = newFake();

        fake.seed(ROLES, { metadata: { name: 'ours', labels: MANAGED } });
        fake.forbid('DELETE', new RegExp(`^${ ROLES }/`));
        await expect(newClient(fake).cleanup({ allRuns: true })).rejects.toMatchObject({ code: 'cleanup', detail: 'roles: 1 roles' });
      });
    });

    describe('pre-0.2 objects', () => {
      const legacyPaths = [
        `${ DEPLOYMENTS }/${ LEGACY_NAME }`,
        `${ SERVICES }/${ LEGACY_NAME }`,
        `${ CLUSTER_ROLE_BINDINGS }/${ LEGACY_RBAC_NAME }`,
        `${ SERVICE_ACCOUNTS }/${ LEGACY_RBAC_NAME }`,
        `${ CLUSTER_ROLES }/${ LEGACY_RBAC_NAME }`,
      ];

      function seedLegacy(fake: FakeK8s, ours: boolean): void {
        const labels = ours ? { app: APP_LABEL } : { app: 'someone-else' };

        fake.seed(DEPLOYMENTS, { metadata: { name: LEGACY_NAME, labels } });
        fake.seed(SERVICES, { metadata: { name: LEGACY_NAME, labels } });
        fake.seed(CLUSTER_ROLES, { metadata: { name: LEGACY_RBAC_NAME } });
        fake.seed(SERVICE_ACCOUNTS, { metadata: { name: LEGACY_RBAC_NAME } });
        fake.seed(CLUSTER_ROLE_BINDINGS, {
          metadata: { name: LEGACY_RBAC_NAME },
          roleRef:  {
            apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: LEGACY_RBAC_NAME
          },
          subjects: [{
            kind: 'ServiceAccount', name: LEGACY_RBAC_NAME, namespace: ours ? NS : 'elsewhere'
          }]
        });
      }

      it('removes them when they are recognisably ours', async() => {
        const fake = newFake();

        seedLegacy(fake, true);
        await newClient(fake).cleanup({ allRuns: true });
        legacyPaths.forEach((p) => expect(fake.has(p)).toBe(false));
      });

      it('leaves objects with the same names alone when they are not ours', async() => {
        const fake = newFake();

        seedLegacy(fake, false);
        await newClient(fake).cleanup({ allRuns: true });
        legacyPaths.forEach((p) => expect(fake.has(p)).toBe(true));
      });

      it('does not touch them in a default cleanup', async() => {
        const fake = newFake();
        const client = newClient(fake);

        await client.startCollection();
        seedLegacy(fake, true);
        await client.cleanup();
        legacyPaths.forEach((p) => expect(fake.has(p)).toBe(true));
      });

      it('tolerates being forbidden to read or delete them', async() => {
        const fake = newFake();

        seedLegacy(fake, true);
        fake.forbid('DELETE', new RegExp(`/${ LEGACY_NAME }$|/${ LEGACY_RBAC_NAME }$`));
        await expect(newClient(fake).cleanup({ allRuns: true })).resolves.toBeUndefined();

        const denied = newFake().forbid('GET', new RegExp(`/${ LEGACY_NAME }$|/${ LEGACY_RBAC_NAME }$`));

        await expect(newClient(denied).cleanup({ allRuns: true })).resolves.toBeUndefined();
      });
    });
  });

  describe('beaconCleanup', () => {
    let fetchMock: jest.Mock;
    const realFetch = globalThis.fetch;

    beforeEach(() => {
      fetchMock = jest.fn(() => Promise.resolve({}));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
    });

    afterEach(() => {
      globalThis.fetch = realFetch;
      document.cookie = 'CSRF=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
    });

    it('does nothing for a client that never started a run', () => {
      newClient(new FakeK8s()).beaconCleanup();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('deletes the namespace and the ClusterRole, by uid, with keepalive requests carrying the CSRF token', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      const n = names(client);
      const uids = [fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`)?.metadata?.uid, fake.get(n.nsItem)?.metadata?.uid];

      document.cookie = 'CSRF=abc%3D1';
      client.beaconCleanup();
      // The ClusterRole first: it must not depend on the namespace terminating.
      expect(fetchMock.mock.calls.map((c) => c[0])).toStrictEqual([
        `/k8s/clusters/c-m-test${ CLUSTER_ROLES }/${ n.rbac }`,
        `/k8s/clusters/c-m-test${ n.nsItem }`,
      ]);
      fetchMock.mock.calls.forEach(([, init], i) => {
        expect(init).toStrictEqual(expect.objectContaining({
          method: 'DELETE', keepalive: true, credentials: 'same-origin'
        }));
        expect(init.headers['X-Api-Csrf']).toBe('abc=1');
        expect(JSON.parse(init.body)).toStrictEqual({
          kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background', preconditions: { uid: uids[i] }
        });
      });
    });

    it('sends nothing for objects whose create was never confirmed', async() => {
      const fake = newFake();

      fake.fail('POST', new RegExp(`^${ NAMESPACES }$`), 500, 'boom', 1);
      const client = newClient(fake);

      await client.startCollection().catch(() => undefined);
      client.beaconCleanup();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends no CSRF header without the cookie and swallows network errors', async() => {
      const fake = newFake();
      const client = newClient(fake);

      await client.startCollection();
      fetchMock.mockImplementation(() => Promise.reject(new TypeError('offline')));
      expect(() => client.beaconCleanup()).not.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchMock.mock.calls[0][1].headers['X-Api-Csrf']).toBeUndefined();
    });
  });

  describe('diagnose', () => {
    let fake: FakeK8s;
    let client: BundleManagerClient;
    let bundle: string;
    let jobPath: string;
    let jobUid: string | undefined;

    function setJob(patch: Record<string, unknown>): void {
      Object.assign(fake.objects.get(jobPath) as K8sObj, patch);
    }

    function seedPod(status: Record<string, unknown>, labels: Record<string, string> = { app: APP_LABEL, [RUN_LABEL]: bundle }, name = 'manager-pod', spec: Record<string, unknown> = {}): void {
      fake.seed(names(client).pods, {
        metadata: { name, labels }, spec, status
      });
    }

    function seedEvent(name: string, extra: Record<string, unknown>): void {
      fake.seed(names(client).events, {
        metadata:       { name },
        involvedObject: {
          kind: 'Job', name: names(client).manager, uid: jobUid
        },
        reason: 'FailedCreate',
        type:   'Warning',
        ...extra
      });
    }

    function waiting(reason: string, message?: string): Record<string, unknown> {
      return { phase: 'Pending', containerStatuses: [{ state: { waiting: { reason, message } } }] };
    }

    const lastCalls = (): RecordedCall[] => fake.calls;

    beforeEach(async() => {
      fake = newFake();
      client = newClient(fake);
      bundle = await client.startCollection();
      jobPath = names(client).job;
      jobUid = fake.get(jobPath)?.metadata?.uid;
      fake.calls = [];
    });

    it('reports a Job that no longer exists, belongs to another run, or is being deleted as gone', async() => {
      setJob({ metadata: { ...fake.get(jobPath)?.metadata, deletionTimestamp: '2026-01-01T00:00:00Z' } });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'gone', code: 'jobGone' });
      setJob({
        metadata: {
          ...fake.get(jobPath)?.metadata, deletionTimestamp: undefined, labels: { [RUN_LABEL]: 'rancher-bundle-other' }
        }
      });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'gone', code: 'jobGone' });
      fake.objects.delete(jobPath);
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'gone', code: 'jobGone' });
    });

    // A1: the manager exits 0 when its pod is deleted or drained, so the Job completes and never
    // retries; waiting for a pod that will not come helps nobody.
    it('reports a Job that completed while the manager does not answer as collectorStopped', async() => {
      setJob({ status: { conditions: [{ type: 'Complete', status: 'True' }], succeeded: 1 } });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'failed', code: 'collectorStopped' });
      setJob({ status: { succeeded: 1 } });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'failed', code: 'collectorStopped' });
      setJob({ status: { conditions: [{ type: 'Complete', status: 'False' }] } });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'starting', code: 'podPending' });
    });

    it('reports a failed Job condition with its message or reason', async() => {
      setJob({
        status: {
          conditions: [{
            type: 'Failed', status: 'True', reason: 'DeadlineExceeded', message: 'Job was active longer than specified deadline'
          }]
        }
      });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'jobFailed', detail: 'Job was active longer than specified deadline'
      });
      setJob({
        status: {
          conditions: [{
            type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded'
          }]
        }
      });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'jobFailed', detail: 'BackoffLimitExceeded'
      });
      setJob({ status: { conditions: [{ type: 'Failed', status: 'False' }] } });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'starting', code: 'podPending' });
    });

    it('reports an admission rejection from the newest FailedCreate event of this Job', async() => {
      seedEvent('newest', { lastTimestamp: '2026-01-01T10:05:00Z', message: 'newest' });
      seedEvent('oldest', { lastTimestamp: '2026-01-01T10:00:00Z', message: 'oldest' });
      seedEvent('ok', {
        reason: 'SuccessfulCreate', type: 'Normal', message: 'Created pod', lastTimestamp: '2026-01-01T11:00:00Z'
      });
      seedEvent('other-job', {
        involvedObject: {
          kind: 'Job', name: 'x', uid: 'x'
        },
        message:       'not ours',
        lastTimestamp: '2026-01-01T12:00:00Z'
      });

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'podCreateFailed', detail: 'newest'
      });
      expect(lastCalls().find((c) => c.path === names(client).events)?.query.get('fieldSelector')).toBe(`involvedObject.uid=${ jobUid }`);
    });

    it('reports a Pod Security rejection as podSecurity', async() => {
      const message = 'Error creating: pods "x" is forbidden: violates PodSecurity "restricted:latest": host namespaces (hostPID=true)';

      seedEvent('psa', { lastTimestamp: '2026-01-01T10:05:00Z', message });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'podSecurity', detail: message
      });
    });

    it('reports a run whose namespace is gone or terminating as gone', async() => {
      const { nsItem } = names(client);

      (fake.objects.get(nsItem) as K8sObj).metadata = { ...fake.get(nsItem)?.metadata, deletionTimestamp: '2026-01-01T00:00:00Z' };
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'gone', code: 'jobGone' });
      fake.objects.delete(nsItem);
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'gone', code: 'jobGone' });
    });

    it('waits for the pod when there is no pod and no event', async() => {
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'starting', code: 'podPending' });
      expect(lastCalls().find((c) => c.path === names(client).pods)?.query.get('labelSelector')).toBe(`app=${ APP_LABEL },${ RUN_LABEL }=${ bundle }`);
    });

    it('looks at the manager pod, not a node agent pod of the same run', async() => {
      seedPod(waiting('ImagePullBackOff', 'node-3 cannot pull'), { app: 'support-bundle-agent', [RUN_LABEL]: bundle }, 'a-agent-pod');
      seedPod({ phase: 'Running', containerStatuses: [{ state: { running: {} } }] }, { app: APP_LABEL, [RUN_LABEL]: bundle }, 'b-manager-pod');

      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'running', code: 'running' });
    });

    it.each(['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName'])('reports %s as an image pull failure', async(reason) => {
      seedPod(waiting(reason, 'Back-off pulling image "x"'));

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'imagePull', detail: `${ reason }: Back-off pulling image "x"`
      });
    });

    it.each(['CrashLoopBackOff', 'CreateContainerConfigError', 'CreateContainerError'])('reports %s as a container failure', async(reason) => {
      seedPod(waiting(reason));

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'containerFailed', detail: `${ reason }:`
      });
    });

    it('does not treat a normal waiting reason as fatal', async() => {
      seedPod(waiting('ContainerCreating'));

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'starting', detail: 'Pending'
      });
    });

    // R3-9: a manager stopped mid-run (exit 143 on SIGTERM, OOM) is replaced by the Job while it
    // has retries left; only the last one ends the run.
    it('reports a terminated collector as restarting while the Job has retries left', async() => {
      seedPod({ phase: 'Failed', containerStatuses: [{ state: { terminated: { reason: 'Error', exitCode: 143 } } }] });

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'restarting', detail: 'Error 143'
      });
      setJob({ status: { failed: 1 } });
      await expect(client.diagnose()).resolves.toMatchObject({ state: 'starting', code: 'restarting' });
    });

    it('reports a terminated collector as stopped when no retries are left', async() => {
      seedPod({ phase: 'Failed', containerStatuses: [{ state: { terminated: { reason: 'OOMKilled', exitCode: 137 } } }] });
      setJob({ status: { failed: MANAGER_BACKOFF_LIMIT } });

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'collectorStopped', detail: 'OOMKilled 137'
      });
    });

    it('looks at the replacement pod once the Job started it', async() => {
      seedPod({ phase: 'Failed', containerStatuses: [{ state: { terminated: { reason: 'Error', exitCode: 143 } } }] }, undefined, 'manager-old');
      const old = fake.objects.get(`${ names(client).pods }/manager-old`) as K8sObj;

      old.metadata = { ...old.metadata, creationTimestamp: '2026-01-01T00:00:00Z' };
      setJob({ status: { failed: 1, active: 1 } });
      seedPod({ phase: 'Running' }, undefined, 'manager-new');
      const fresh = fake.objects.get(`${ names(client).pods }/manager-new`) as K8sObj;

      fresh.metadata = { ...fresh.metadata, creationTimestamp: '2026-01-01T00:01:00Z' };
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'running', code: 'running' });
    });

    it('reports an unschedulable pod as starting, with the scheduler message', async() => {
      const message = '0/3 nodes are available: 3 node(s) didn\'t match Pod\'s node affinity/selector.';

      seedPod({
        phase:      'Pending',
        conditions: [{
          type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message
        }]
      });

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'unschedulable', detail: message
      });
    });

    it('reports a running pod on a Ready node', async() => {
      fake.addNode('node-1');
      seedPod({ phase: 'Running', containerStatuses: [{ state: { running: {} } }] }, undefined, undefined, { nodeName: 'node-1' });

      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'running', code: 'running' });
    });

    it('waits with nodeNotReady while the Job can still start a new pod, and fails once it cannot', async() => {
      fake.addNode('node-1', { ready: false });
      seedPod({ phase: 'Running', containerStatuses: [{ state: { running: {} } }] }, undefined, undefined, { nodeName: 'node-1' });

      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'nodeNotReady', detail: 'node-1'
      });
      fake.objects.delete(`${ NODES }/node-1`);
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'nodeNotReady', detail: 'node-1'
      });
      setJob({ status: { failed: MANAGER_BACKOFF_LIMIT } });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'nodeNotReady', detail: 'node-1'
      });
    });

    it('reports an eviction of the newest manager pod, waiting while retries are left', async() => {
      const evictedStatus = {
        phase: 'Failed', reason: 'Evicted', message: 'The node had condition: [DiskPressure].'
      };

      fake.seed(names(client).pods, {
        metadata: {
          name: 'old', labels: { app: APP_LABEL, [RUN_LABEL]: bundle }, creationTimestamp: '2026-01-01T10:00:00Z'
        },
        spec:   { nodeName: 'node-1' },
        status: { phase: 'Running', containerStatuses: [{ state: { running: {} } }] }
      });
      fake.seed(names(client).pods, {
        metadata: {
          name: 'new', labels: { app: APP_LABEL, [RUN_LABEL]: bundle }, creationTimestamp: '2026-01-01T11:00:00Z'
        },
        spec:   { nodeName: 'node-2' },
        status: evictedStatus
      });
      setJob({ status: { failed: 1 } });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'starting', code: 'evicted', detail: 'node-2: The node had condition: [DiskPressure].'
      });
      setJob({
        status: {
          failed:     3,
          conditions: [{
            type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit'
          }]
        }
      });
      await expect(client.diagnose()).resolves.toStrictEqual({
        state: 'failed', code: 'evicted', detail: 'node-2: The node had condition: [DiskPressure].'
      });
    });

    it('looks at the newest manager pod when the Job has started several', async() => {
      fake.addNode('node-1');
      fake.seed(names(client).pods, {
        metadata: {
          name: 'z-old', labels: { app: APP_LABEL, [RUN_LABEL]: bundle }, creationTimestamp: '2026-01-01T10:00:00Z'
        },
        status: {
          phase: 'Failed', reason: 'Evicted', message: 'gone'
        }
      });
      fake.seed(names(client).pods, {
        metadata: {
          name: 'a-new', labels: { app: APP_LABEL, [RUN_LABEL]: bundle }, creationTimestamp: '2026-01-01T11:00:00Z'
        },
        spec:   { nodeName: 'node-1' },
        status: { phase: 'Running', containerStatuses: [{ state: { running: {} } }] }
      });
      await expect(client.diagnose()).resolves.toStrictEqual({ state: 'running', code: 'running' });
    });

    it('propagates a forbidden Job read', async() => {
      fake.forbid('GET', new RegExp(`^${ jobPath }$`));

      await expect(client.diagnose()).rejects.toMatchObject({ code: 'forbidden' });
    });
  });

  describe('cluster IDs that need URL encoding', () => {
    const id = 'c-m-a b/c?d#e';

    it('encodes the ID in every URL and decodes back to the same ID', async() => {
      const fake = newFake();
      const client = newClient(fake, id);

      fake.on('GET', /\/proxy\/status$/, () => ({
        Progress: 1, Phase: 'x', Error: false
      }));
      await client.startCollection();
      await client.diagnose();
      await client.getStatus();
      await client.cleanup();

      expect(client.proxyBase.startsWith(`/k8s/clusters/${ encodeURIComponent(id) }/`)).toBe(true);
      fake.calls.forEach((c) => {
        expect(c.rawClusterId).toBe(encodeURIComponent(id));
        expect(c.clusterId).toBe(id);
      });
    });
  });
});

describe('app namespaces', () => {
  it('collects the namespaces of installed apps when they exist', () => {
    const out = computeNamespaces('c-m-abcd1234', [], ['cattle-monitoring-system', 'longhorn-system', 'harvester-system', 'team-app']);

    expect(out).toStrictEqual(expect.arrayContaining(['cattle-monitoring-system', 'longhorn-system', 'harvester-system']));
    expect(out).not.toContain('team-app');
    expect(out).not.toContain('cattle-logging-system');
  });

  it('does not ask for app namespaces when the namespace list is unknown', () => {
    const out = computeNamespaces('c-m-abcd1234');

    APP_NAMESPACES.forEach((ns) => expect(out).not.toContain(ns));
  });
});

describe('extendDeadline', () => {
  async function started(startedSecondsAgo: number, deadline?: number) {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection();
    const path = names(client).job;
    const job = fake.objects.get(path) as K8sObj & { spec: Record<string, unknown>; status?: Record<string, unknown> };
    const now = Date.parse('2026-12-05T12:00:00Z');

    job.status = { ...(job.status || {}), startTime: new Date(now - startedSecondsAgo * 1000).toISOString() };
    if (deadline !== undefined) {
      job.spec.activeDeadlineSeconds = deadline;
    }

    return {
      fake, client, path, now
    };
  }

  it('adds one hour to the current deadline', async() => {
    const t = await started(60, 7200);
    const at = await t.client.extendDeadline(t.now);
    const job = t.fake.get(t.path) as K8sObj & { spec: { activeDeadlineSeconds: number } };

    expect(job.spec.activeDeadlineSeconds).toBe(7200 + EXTEND_SECONDS);
    expect(at).toBe(t.now - 60 * 1000 + (7200 + EXTEND_SECONDS) * 1000);
  });

  it('counts from now when the current deadline has already passed, by the cluster start time', async() => {
    const t = await started(5400, 3600);
    const at = await t.client.extendDeadline(t.now);
    const job = t.fake.get(t.path) as K8sObj & { spec: { activeDeadlineSeconds: number } };

    expect(job.spec.activeDeadlineSeconds).toBe(5400 + EXTEND_SECONDS);
    expect(at).toBe(t.now + EXTEND_SECONDS * 1000);
    const patch = t.fake.callsMatching('PATCH', t.path).pop();

    expect(patch?.headers['Content-Type']).toBe('application/merge-patch+json');
    expect(patch?.data).toStrictEqual({ spec: { activeDeadlineSeconds: 5400 + EXTEND_SECONDS } });
  });

  it('never goes beyond the maximum lifetime, and says so once it is reached', async() => {
    const t = await started(MAX_DEADLINE_SECONDS - 600, MAX_DEADLINE_SECONDS - 1200);

    expect(await t.client.extendDeadline(t.now)).toBeDefined();
    expect((t.fake.get(t.path) as K8sObj & { spec: { activeDeadlineSeconds: number } }).spec.activeDeadlineSeconds).toBe(MAX_DEADLINE_SECONDS);
    expect(await t.client.extendDeadline(t.now)).toBeUndefined();
  });

  it('sends nothing once the deadline is at the maximum', async() => {
    const t = await started(60, MAX_DEADLINE_SECONDS);
    const before = t.fake.callsMatching('PATCH', t.path).length;

    expect(await t.client.extendDeadline(t.now)).toBeUndefined();
    expect(t.fake.callsMatching('PATCH', t.path)).toHaveLength(before);
  });

  it('refuses to touch a Job of another run', async() => {
    const t = await started(60);
    const job = t.fake.objects.get(t.path) as K8sObj;

    (job.metadata as { labels: Record<string, string> }).labels['rancher/supportbundle'] = 'rancher-bundle-other';
    await expect(t.client.extendDeadline(t.now)).rejects.toBeInstanceOf(BundleError);
  });
});

describe('cleanup under partial failure', () => {
  /** An axios-style timeout: no HTTP status at all. */
  const timeoutError = () => Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });

  async function startedRun() {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection();

    return {
      fake, client, n: names(client)
    };
  }

  it('treats objects that are already gone (404) as removed', async() => {
    const { fake, client, n } = await startedRun();

    fake.fail('DELETE', new RegExp(`^${ n.nsItem }$`), 404, 'not found');
    await expect(client.cleanup()).resolves.toBeUndefined();
    expect(fake.has(`${ CLUSTER_ROLES }/${ n.rbac }`)).toBe(false);
  });

  it('reports a 403 and a timeout together, after trying both', async() => {
    const { fake, client, n } = await startedRun();

    fake.forbid('DELETE', new RegExp(`^${ n.nsItem }$`));
    fake.on('DELETE', new RegExp(`^${ CLUSTER_ROLES }/`), () => {
      throw timeoutError();
    });
    const err = await client.cleanup().catch((e) => e);

    expect(err).toBeInstanceOf(BundleError);
    expect(err.code).toBe('cleanup');
    expect(err.detail).toContain('namespace: DELETE');
    expect(err.detail).toContain('forbidden');
    expect(err.detail).toContain('clusterrole: DELETE');
    expect(err.detail).toContain('timeout of 30000ms exceeded');
  });

  it('a retry after a failed cleanup removes what was left', async() => {
    const { fake, client } = await startedRun();

    fake.forbid('DELETE', /^\/api\/v1\/namespaces\//, 1);
    fake.fail('DELETE', new RegExp(`^${ CLUSTER_ROLES }/`), 503, 'tunnel down', 1);
    await expect(client.cleanup()).rejects.toMatchObject({ code: 'cleanup' });
    await expect(client.cleanup()).resolves.toBeUndefined();
    expect(leftovers(fake)).toStrictEqual([]);
  });

  it('a retry while the namespace is still terminating succeeds', async() => {
    const { fake, client, n } = await startedRun();

    fake.fail('DELETE', new RegExp(`^${ CLUSTER_ROLES }/`), 503, 'tunnel down', 1);
    await expect(client.cleanup()).rejects.toMatchObject({ code: 'cleanup' });
    expect(fake.get(n.nsItem)?.metadata?.deletionTimestamp).toBeTruthy();
    await expect(client.cleanup()).resolves.toBeUndefined();
  });

  it('an allRuns sweep that cannot list one kind still sweeps the others and names it', async() => {
    const { fake, client, n } = await startedRun();

    fake.forbid('GET', new RegExp(`^${ SERVICES }$`));
    // The run is live (its Job is active): only `replace` sweeps it.
    const err = await client.cleanup({ allRuns: true, replace: true }).catch((e) => e);

    expect(err).toMatchObject({ code: 'cleanup' });
    expect(err.detail).toContain('services');
    expect(fake.get(n.nsItem)?.metadata?.deletionTimestamp).toBeTruthy();
    expect(fake.has(`${ CLUSTER_ROLES }/${ n.rbac }`)).toBe(false);
  });

  it('a namespace delete that times out is reported and does not stop the RBAC removal', async() => {
    const { fake, client, n } = await startedRun();

    fake.on('DELETE', new RegExp(`^${ n.nsItem }$`), () => {
      throw timeoutError();
    });
    await expect(client.cleanup()).rejects.toMatchObject({ code: 'cleanup', detail: expect.stringMatching(/namespace: DELETE .*timeout/) });
    expect(fake.has(`${ CLUSTER_ROLES }/${ n.rbac }`)).toBe(false);
    expect(fake.get(n.nsItem)?.metadata?.deletionTimestamp).toBeUndefined();
  });
});

describe('extendDeadline boundaries', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');

  async function withJob(status: Record<string, unknown> | undefined, deadline?: number, creation?: string) {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection();
    const path = names(client).job;
    const job = fake.objects.get(path) as K8sObj & { spec: Record<string, unknown>; status?: Record<string, unknown>; metadata: Record<string, unknown> };

    job.status = status;
    if (creation !== undefined) {
      job.metadata.creationTimestamp = creation;
    }
    if (deadline !== undefined) {
      job.spec.activeDeadlineSeconds = deadline;
    }

    return {
      fake, client, path
    };
  }
  const startedAgo = (s: number) => ({ startTime: new Date(NOW - s * 1000).toISOString() });
  const deadlineOf = (fake: FakeK8s, path: string) => (fake.get(path) as K8sObj & { spec: { activeDeadlineSeconds: number } }).spec.activeDeadlineSeconds;

  it('one second below the maximum: extends to exactly the maximum', async() => {
    const t = await withJob(startedAgo(60), MAX_DEADLINE_SECONDS - 1);
    const at = await t.client.extendDeadline(NOW);

    expect(deadlineOf(t.fake, t.path)).toBe(MAX_DEADLINE_SECONDS);
    expect(at).toBe(NOW - 60 * 1000 + MAX_DEADLINE_SECONDS * 1000);
  });

  it('a deadline that ends exactly now gets one more hour from now', async() => {
    const t = await withJob(startedAgo(7200), 7200);

    expect(await t.client.extendDeadline(NOW)).toBe(NOW + EXTEND_SECONDS * 1000);
    expect(deadlineOf(t.fake, t.path)).toBe(7200 + EXTEND_SECONDS);
  });

  it('a browser clock behind the cluster does not shorten the deadline', async() => {
    // the cluster says the Job started in the browser's future
    const t = await withJob({ startTime: new Date(NOW + 600 * 1000).toISOString() }, 7200);
    const at = await t.client.extendDeadline(NOW);

    expect(deadlineOf(t.fake, t.path)).toBe(7200 + EXTEND_SECONDS);
    expect(at).toBe(NOW + 600 * 1000 + (7200 + EXTEND_SECONDS) * 1000);
  });

  it('falls back to the creation time without a start time', async() => {
    const t = await withJob(undefined, 7200, new Date(NOW - 120 * 1000).toISOString());

    expect(await t.client.extendDeadline(NOW)).toBe(NOW - 120 * 1000 + (7200 + EXTEND_SECONDS) * 1000);
  });

  it('refuses without any start or creation time', async() => {
    const t = await withJob(undefined, 7200, '');
    const patches = t.fake.callsMatching('PATCH', t.path).length;

    await expect(t.client.extendDeadline(NOW)).rejects.toMatchObject({ code: 'request' });
    expect(t.fake.callsMatching('PATCH', t.path)).toHaveLength(patches);
  });

  it('a Job that is gone is an error, not a silent no-op', async() => {
    const t = await withJob(startedAgo(60), 7200);

    t.fake.objects.delete(t.path);
    await expect(t.client.extendDeadline(NOW)).rejects.toBeInstanceOf(BundleError);
  });

  it('a forbidden patch is reported as forbidden', async() => {
    const t = await withJob(startedAgo(60), 7200);

    t.fake.forbid('PATCH', new RegExp(`^${ t.path }$`));
    await expect(t.client.extendDeadline(NOW)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('two extensions at once add one hour, not two', async() => {
    const t = await withJob(startedAgo(60), 7200);
    const [a, b] = await Promise.all([t.client.extendDeadline(NOW), t.client.extendDeadline(NOW)]);

    expect(a).toBe(b);
    expect(deadlineOf(t.fake, t.path)).toBe(7200 + EXTEND_SECONDS);
  });

  it('repeated extensions stop exactly at the maximum', async() => {
    const t = await withJob(startedAgo(60), 7200);
    const results: Array<number | undefined> = [];

    for (let i = 0; i < 6; i++) {
      results.push(await t.client.extendDeadline(NOW));
    }
    expect(deadlineOf(t.fake, t.path)).toBe(MAX_DEADLINE_SECONDS);
    expect(results.filter((r) => r !== undefined)).toHaveLength((MAX_DEADLINE_SECONDS - 7200) / EXTEND_SECONDS);
    expect(results[results.length - 1]).toBeUndefined();
  });
});

describe('dialog fields', () => {
  it('maps timeout and expiration to a capped deadline', () => {
    expect(runDeadlineSeconds()).toBe(80 * 60);
    expect(RUN_DEADLINE_SECONDS).toBe(80 * 60);
    expect(runDeadlineSeconds(10, 20)).toBe(30 * 60);
    expect(runDeadlineSeconds(0, -5)).toBe(80 * 60);
    expect(runDeadlineSeconds(1000, 1000)).toBe(6 * 60 * 60);
    expect(runDeadlineSeconds(10.7, 20)).toBe(30 * 60);
  });

  it('accepts only absolute http(s) URLs', () => {
    expect(isHttpUrl('https://x.example/a?b=1')).toBe(true);
    expect(isHttpUrl(' http://x ')).toBe(true);
    ['', 'x.example', 'ftp://x', 'javascript:alert(1)', 'https://', 'mailto:a@b'].forEach((u) => expect(isHttpUrl(u)).toBe(false));
  });

  it('escapes $ so Kubernetes does not expand variables in user text', () => {
    expect(literalEnv('a $(X) $$ b')).toBe('a $$(X) $$$$ b');
  });

  it('drops an invalid issue URL and a blank description', async() => {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection({ issueUrl: 'not a url', description: '   ' });
    const env = envOf(fake.get(names(client).job));

    expect(env.SUPPORT_BUNDLE_ISSUE_URL).toBeUndefined();
    expect(env.SUPPORT_BUNDLE_DESCRIPTION).toBeUndefined();
  });

  it('reads the Harvester support bundle settings, or nothing on other clusters', async() => {
    const fake = newFake();
    const client = newClient(fake);

    await expect(client.harvesterDefaults()).resolves.toStrictEqual({
      timeoutMinutes: undefined, expirationMinutes: undefined, nodeTimeoutMinutes: undefined, namespaces: undefined
    });
    fake.forbid('GET', /harvesterhci/);
    await expect(client.harvesterDefaults()).resolves.toBeUndefined();
  });
});

describe('rancher-webhook on namespace creation (no cattle-system fallback)', () => {
  const DOWN = 'Internal error occurred: failed calling webhook "rancher.cattle.io.namespaces.create-non-kubesystem": failed to call webhook: Post "https://rancher-webhook.cattle-system.svc:443/v1/webhook/validation/namespaces?timeout=10s": dial tcp 10.43.12.7:443: connect: connection refused';
  const DENIED = 'admission webhook "rancher.cattle.io.namespaces.create-non-kubesystem" denied the request: Unauthorized';

  it('recognises an unreachable webhook and a webhook denial', () => {
    expect(isWebhookUnavailable(k8sError(500, DOWN))).toBe(true);
    expect(isWebhookUnavailable(k8sError(500, 'Internal error: webhook rancher.cattle.io timed out'))).toBe(true);
    expect(isWebhookUnavailable(k8sError(500, 'etcdserver: request timed out'))).toBe(false);
    expect(isWebhookUnavailable(k8sError(500, 'admission webhook denied'))).toBe(false);
    expect(isWebhookUnavailable(k8sError(403, DENIED))).toBe(false);
    expect(isWebhookDenial(k8sError(403, DENIED))).toBe(true);
    expect(isWebhookDenial(k8sError(403, 'namespaces is forbidden: User "u" cannot create resource'))).toBe(false);
  });

  it('fails the start with `webhook` naming the webhook, and creates nothing anywhere', async() => {
    const fake = newFake();

    fake.fail('POST', /^\/api\/v1\/namespaces$/, 500, DOWN);
    const err = await newClient(fake).startCollection().catch((e) => e);

    expect(err).toBeInstanceOf(BundleError);
    expect(err.code).toBe('webhook');
    expect(err.detail).toContain('rancher.cattle.io');
    // No fallback: nothing was created in cattle-system or elsewhere.
    expect(writes(fake).filter((c) => c.method === 'POST' && c.path !== SSAR).map((c) => c.path)).toStrictEqual(['/api/v1/namespaces']);
    expect(leftovers(fake)).toStrictEqual([]);
  });

  it('reports a webhook that goes down later in the start as `webhook` too, and removes the run', async() => {
    const fake = newFake();

    fake.fail('POST', /\/clusterroles$/, 500, 'Internal error occurred: failed calling webhook "rancher.cattle.io.clusterroles": context deadline exceeded');
    await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'webhook' });
    expect(leftovers(fake)).toStrictEqual([]);
  });

  it('turns the webhook refusing the Pod Security labels into `psaDenied`', async() => {
    const fake = newFake();

    fake.fail('POST', /^\/api\/v1\/namespaces$/, 403, DENIED);
    await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'psaDenied', detail: expect.stringContaining('denied the request') });
  });

  it('keeps a plain RBAC 403 on the namespace as `forbidden`', async() => {
    const fake = newFake();

    fake.forbid('POST', /^\/api\/v1\/namespaces$/);
    await expect(newClient(fake).startCollection()).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('checks updatepsa on projects, which the webhook requires for the Pod Security labels', async() => {
    const asked: Array<Record<string, string | undefined>> = [];
    const fake = newFake({
      access: (a) => {
        asked.push(a);

        return a.verb !== 'updatepsa';
      }
    });

    await expect(newClient(fake).checkAccess()).resolves.toStrictEqual({ allowed: false, missing: ['updatePsa'] });
    expect(asked).toContainEqual({
      verb: 'updatepsa', group: 'management.cattle.io', resource: 'projects'
    });
  });
});

describe('self-cleanup RBAC for a collector that removes its own run', () => {
  it('lets the run ServiceAccount delete only its own namespace, ClusterRole and binding', async() => {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection();
    const n = names(client);
    const role = fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`) as K8sObj & { rules: Rule[] };
    const named = role.rules.filter((r) => !!r.resourceNames);

    expect(named).toStrictEqual([
      {
        apiGroups: [''], resources: ['namespaces'], verbs: ['delete'], resourceNames: [client.namespace]
      },
      {
        apiGroups: ['rbac.authorization.k8s.io'], resources: ['clusterroles', 'clusterrolebindings'], verbs: ['delete'], resourceNames: [n.rbac]
      },
    ]);
    // Every rule that is not read-only names its objects.
    role.rules.filter((r) => r.verbs.some((v) => !['get', 'list', 'watch'].includes(v))).forEach((r) => expect(r.resourceNames?.length).toBe(1));
    // The ServiceAccount, the ClusterRole and its binding share the name the pod knows.
    const job = fake.get(n.job) as K8sObj & { spec: { template: { spec: { serviceAccountName: string } } } };

    expect(job.spec.template.spec.serviceAccountName).toBe(n.rbac);
    expect(fake.has(`${ CLUSTER_ROLE_BINDINGS }/${ n.rbac }`)).toBe(true);
  });
});

describe('checkTimes', () => {
  it('needs the timeout to outlast the node timeout by the margin', () => {
    expect(checkTimes(34, 30, 30)).toMatchObject({ error: 'timeoutBelowNode', minTimeout: 30 + TIMEOUT_MARGIN_MINUTES });
    expect(checkTimes(35, 30, 30).error).toBeUndefined();
    expect(checkTimes(DEFAULT_TIMEOUT_MINUTES, null, null).error).toBeUndefined();
    // supportconfig raises the node timeout to 35.
    expect(checkTimes(39, 30, 10, true)).toMatchObject({ error: 'timeoutBelowNode', minTimeout: 40 });
    // Harvester's shipped default of 10 does not fit its own node timeout.
    expect(checkTimes(10, 30, 30).error).toBe('timeoutBelowNode');
  });

  it('says how long the bundle is kept when timeout plus expiration pass six hours', () => {
    expect(checkTimes(300, 120, 30)).toMatchObject({ keptMinutes: 60 });
    expect(checkTimes(300, 60, 30).keptMinutes).toBeUndefined();
    expect(checkTimes(356, 30, 30)).toMatchObject({ error: 'timeoutTooLong', maxTimeout: 355 });
    expect(checkTimes(355, 30, 30)).toMatchObject({ keptMinutes: 5 });
  });

  it('takes the defaults for empty or zero fields', () => {
    expect(checkTimes(null, 0, undefined)).toStrictEqual({ minTimeout: 35, maxTimeout: 355 });
  });
});

describe('the sweep keeps live runs and starts in progress', () => {
  const OLD = '2026-01-01T00:00:00Z';
  const runLabels = (bundle: string) => ({ ...MANAGED, [RUN_LABEL]: bundle });

  function seedRun(fake: FakeK8s, bundle: string, opts: { job?: 'active' | 'failed'; created?: string } = {}): string {
    const ns = `${ RUN_NAMESPACE_PREFIX }${ bundle.slice(BUNDLE_PREFIX.length) }`;
    const created = opts.created || OLD;

    fake.seed(NAMESPACES, {
      metadata: {
        name: ns, labels: runLabels(bundle), creationTimestamp: created
      }
    });
    fake.seed(CLUSTER_ROLES, {
      metadata: {
        name: `${ RBAC_PREFIX }${ bundle.slice(BUNDLE_PREFIX.length) }`, labels: runLabels(bundle), creationTimestamp: created
      }
    });
    fake.seed(CLUSTER_ROLE_BINDINGS, {
      metadata: {
        name: `${ RBAC_PREFIX }${ bundle.slice(BUNDLE_PREFIX.length) }`, labels: runLabels(bundle), creationTimestamp: created
      }
    });
    if (opts.job) {
      fake.seed(`/apis/batch/v1/namespaces/${ ns }/jobs`, {
        metadata: {
          name: `${ MANAGER_PREFIX }${ bundle.slice(BUNDLE_PREFIX.length) }`, namespace: ns, labels: runLabels(bundle), creationTimestamp: created
        },
        ...(opts.job === 'failed' ? { status: { conditions: [{ type: 'Failed', status: 'True' }] } } : {})
      });
    }

    return ns;
  }

  it('removes abandoned runs (Job gone or failed) but keeps a running one and a young one', async() => {
    const fake = newFake();
    const live = seedRun(fake, `${ BUNDLE_PREFIX }live`, { job: 'active' });
    const young = seedRun(fake, `${ BUNDLE_PREFIX }young`, { created: new Date(Date.now() - 1000).toISOString() });
    const gone = seedRun(fake, `${ BUNDLE_PREFIX }gone`);
    const failed = seedRun(fake, `${ BUNDLE_PREFIX }failed`, { job: 'failed' });

    await newClient(fake).cleanup({ allRuns: true });
    const deleted = fake.callsMatching('DELETE', /./).map((c) => c.path);

    [gone, failed].forEach((ns) => expect(deleted).toContain(`${ NAMESPACES }/${ ns }`));
    ['gone', 'failed'].forEach((id) => {
      expect(deleted).toContain(`${ CLUSTER_ROLES }/${ RBAC_PREFIX }${ id }`);
      expect(deleted).toContain(`${ CLUSTER_ROLE_BINDINGS }/${ RBAC_PREFIX }${ id }`);
    });
    [live, young].forEach((ns) => expect(deleted).not.toContain(`${ NAMESPACES }/${ ns }`));
    ['live', 'young'].forEach((id) => expect(deleted.filter((d) => d.endsWith(`${ RBAC_PREFIX }${ id }`))).toStrictEqual([]));
  });

  it('with replace, removes the live and the young runs too', async() => {
    const fake = newFake();
    const live = seedRun(fake, `${ BUNDLE_PREFIX }live`, { job: 'active' });
    const young = seedRun(fake, `${ BUNDLE_PREFIX }young`, { created: new Date(Date.now() - 1000).toISOString() });

    await newClient(fake).cleanup({ allRuns: true, replace: true });
    const deleted = fake.callsMatching('DELETE', /./).map((c) => c.path);

    [live, young].forEach((ns) => expect(deleted).toContain(`${ NAMESPACES }/${ ns }`));
  });

  // F12: the second dialog's busy check ran before the first one's namespace existed; its sweep
  // must not remove the first run.
  it('a start whose busy check saw nothing does not sweep a run that started meanwhile', async() => {
    const fake = newFake();
    const a = newClient(fake);
    let first = true;
    let aDone: Promise<unknown> = Promise.resolve();
    const b = new BundleManagerClient('c-m-test', {
      dispatch: async(action, payload) => {
        const p = payload as { method?: string; url: string };
        const answer = fake.dispatch(action, payload);

        if (first && (p.method || 'GET') === 'GET' && p.url.includes('/api/v1/namespaces?labelSelector')) {
          // B's busy check got its (empty) answer; A starts completely before B goes on.
          first = false;
          const r = await answer;

          aDone = a.startCollection();
          await aDone;

          return r;
        }

        return answer;
      }
    });

    await b.startCollection();
    await aDone;
    fake.runGc();
    runObjects(a).forEach((path) => expect(fake.has(path)).toBe(true));
    runObjects(b).forEach((path) => expect(fake.has(path)).toBe(true));
  });
});

describe('read access scope (A9)', () => {
  it('grants no watch anywhere: the manager only gets and lists', async() => {
    const fake = newFake();
    const client = newClient(fake);

    await client.startCollection();
    const n = names(client);
    const roles = [
      fake.get(`${ CLUSTER_ROLES }/${ n.rbac }`) as K8sObj & { rules: Rule[] },
      fake.get(`${ n.roles }/${ n.rbac }`) as K8sObj & { rules: Rule[] },
    ];

    roles.forEach((r) => r.rules.forEach((rule) => expect(rule.verbs).not.toContain('watch')));
  });

  it('excludes per-user Rancher data and OIDC clients from collection', () => {
    ['userattributes.management.cattle.io', 'preferences.management.cattle.io', 'oidcclients.management.cattle.io'].forEach((r) => expect(EXCLUDED_RESOURCES).toContain(r));
    expect(new BundleManagerClient('c', newFake()).readRules({ resources: { 'management.cattle.io': ['clusters', 'userattributes', 'preferences', 'oidcclients'] } })[1])
      .toStrictEqual({
        apiGroups: ['management.cattle.io'], resources: ['clusters'], verbs: ['get', 'list']
      });
  });
});

