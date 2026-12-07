/**
 * Talks to a target cluster (through Rancher's authenticated `/k8s/clusters/<id>` proxy) to run a
 * support-bundle-kit manager, follow its progress and fetch the finished bundle.
 *
 * Footprint and safety rules this file keeps:
 * - Every run lives in its own namespace `support-bundle-<id>`, created by the run and labelled as
 *   ours. The manager's write access (the node agent DaemonSet) is limited to that namespace, so it
 *   can never start a pod with a privileged ServiceAccount of another namespace (e.g. `rancher` in
 *   `cattle-system`). The namespace allows privileged pods (Pod Security labels), because the node
 *   agents need hostPID and a hostPath mount.
 * - Order of a start: the Namespace, the Job (suspended, so a start in progress is visible to other
 *   dialogs), the access-token Secret, the run's ClusterRole (owned by the Namespace), then the
 *   ServiceAccount, Role, RoleBinding and Service owned by the Job and the ClusterRoleBinding owned
 *   by the ClusterRole. Only then is the Job started. A start that fails at any point deletes the
 *   Namespace and the ClusterRole, which takes everything else with it.
 * - The Job has `activeDeadlineSeconds` and `ttlSecondsAfterFinished`, so an abandoned run stops
 *   and its namespaced objects remove themselves. Only the empty Namespace and the ClusterRole (with
 *   its binding, whose ServiceAccount is gone, so it grants nothing) can outlive an abandoned run;
 *   the next dialog opened on the cluster sweeps them (runs no longer alive only), as does a start.
 *   The run's ServiceAccount may delete exactly these objects (`selfCleanupRules`), ready for a
 *   collector that removes its own run at the deadline.
 * - Namespace creation goes through Rancher's validating webhook, which fails closed. While it is
 *   down a start fails with `webhook`; there is no fallback to `cattle-system` (see `createRun`).
 * - The manager gets read access only. Core resources are listed explicitly: no Secrets, no
 *   `nodes/proxy`, no `pods/exec`/`attach`/`portforward`. Other groups by their discovered
 *   resources, never `*`.
 * - The manager's bundle and node-upload endpoints require a per-run token (fork image; ignored by
 *   older images, where the endpoints stay open as before). The token reaches the pod through a
 *   Secret, not the pod spec.
 * - Credential-bearing Rancher resources are excluded from collection.
 */

export interface RequestStore {
  dispatch: (action: string, payload?: unknown) => Promise<unknown>;
}

export interface BundleOptions {
  extraNamespaces?: string[];
  debug?: boolean;
  image?: string;
  /** Run node agents on every node, including tainted control-plane and etcd nodes. */
  tolerations?: boolean;
  /** Node collection timeout passed to the manager, e.g. `10m`. */
  nodeTimeout?: string;
  /** Optional link to the issue this bundle is for (http or https); stored in the bundle. */
  issueUrl?: string;
  /** What the bundle is for; stored in the bundle. */
  description?: string;
  /** Minutes the collection may take (default `DEFAULT_TIMEOUT_MINUTES`). */
  timeoutMinutes?: number;
  /** Minutes a finished bundle stays for download after the timeout (default `DEFAULT_EXPIRATION_MINUTES`). */
  expirationMinutes?: number;
  /** Remove a collection that is still running on the cluster instead of refusing to start. */
  replace?: boolean;
  /**
   * Run SUSE supportconfig on the nodes where it is installed. Heavy, and the agents then mount the
   * host read-write; raises the node timeout to at least `SUPPORTCONFIG_NODE_TIMEOUT`.
   */
  supportconfig?: boolean;
}

export interface BundleStatus {
  Progress: number;
  Phase: string;
  Error: boolean;
  ErrorMessage?: string;
  FileName?: string;
  FileSize?: number;
  /** Fork image only: the run this manager belongs to. */
  BundleName?: string;
  /** Fork image only: credential-shaped strings the manager's scan found in the bundle. */
  SecretScanFindings?: number;
  /** Nodes whose data could not be collected (kit 65a6704c and later), at most 20 entries. */
  NodeErrors?: string[];
}

/** What the cluster says about a manager that does not answer; the UI translates the code. */
export type DiagnosisCode =
  'jobGone' | 'jobFailed' | 'podCreateFailed' | 'imagePull' | 'containerFailed' |
  'collectorStopped' | 'unschedulable' | 'podPending' | 'starting' | 'running' | 'nodeNotReady' | 'podSecurity' | 'evicted' | 'restarting';

export interface ManagerDiagnosis {
  /** `failed`/`gone`: the run cannot succeed and the UI should stop waiting. */
  state: 'starting' | 'running' | 'failed' | 'gone';
  code: DiagnosisCode;
  /** The cluster's own message (event, condition, container state), shown verbatim. */
  detail?: string;
}

/** Error codes the UI translates. `detail` is text from the cluster, shown verbatim. */
export type BundleErrorCode = 'busy' | 'invalidNamespace' | 'cleanup' | 'request' | 'forbidden' | 'webhook' | 'psaDenied' | 'noNode';

export class BundleError extends Error {
  code: BundleErrorCode;
  detail?: string;

  constructor(code: BundleErrorCode, detail?: string) {
    super(detail ? `${ code }: ${ detail }` : code);
    this.name = 'BundleError';
    this.code = code;
    this.detail = detail;
  }
}

/** Readable API surface outside the core group; see `discover()`. */
export interface ApiDiscovery {
  /** Group name -> listable top-level resources. */
  resources?: Record<string, string[]>;
}

/** `GET /apis` without aggregated discovery. */
interface LegacyGroupList {
  groups?: Array<{ name?: string; preferredVersion?: { groupVersion?: string }; versions?: Array<{ groupVersion?: string }> }>;
}

interface AggregatedDiscovery {
  kind?: string;
  items?: Array<{
    metadata?: { name?: string };
    versions?: Array<{ version?: string; resources?: Array<{ resource?: string; verbs?: string[] }> }>;
  }>;
}

/** One permission a start needs; the dialog translates each. */
export type AccessCheckId =
  'createNamespaces' | 'deleteNamespaces' | 'createJobs' | 'patchJobs' | 'createSecrets' |
  'createServiceAccounts' | 'createServices' | 'createRoles' | 'createRoleBindings' | 'proxyServices' |
  'createClusterRoles' | 'deleteClusterRoles' | 'createClusterRoleBindings' | 'deleteClusterRoleBindings' | 'grantRead' | 'updatePsa';

export interface AccessCheck {
  /** `undefined` when the cluster could not be asked. */
  allowed?: boolean;
  /** The checks the user fails. */
  missing: AccessCheckId[];
}

interface K8sObject {
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    ownerReferences?: Array<Record<string, unknown>>;
    deletionTimestamp?: string;
    creationTimestamp?: string;
  };
  [key: string]: unknown;
}

interface K8sList<T = K8sObject> {
  items?: T[];
}

interface Condition { type?: string; status?: string; reason?: string; message?: string }

interface PodLike extends K8sObject {
  spec?: { nodeName?: string };
  status?: {
    phase?: string;
    /** `Evicted` for a pod the kubelet evicted (node pressure). */
    reason?: string;
    message?: string;
    conditions?: Condition[];
    containerStatuses?: Array<{ state?: { waiting?: { reason?: string; message?: string }; terminated?: { reason?: string; exitCode?: number; message?: string } } }>;
  };
}

interface NodeLike extends K8sObject {
  spec?: { unschedulable?: boolean; taints?: Array<{ key?: string; effect?: string }> };
  status?: { conditions?: Condition[] };
}

/** Nodes the manager may run on, and the taint keys among them it has to tolerate. */
export interface NodeCandidates {
  names: string[];
  taintKeys: string[];
  /** When no node qualifies: each node with what keeps it out. */
  problems?: string[];
}

interface JobLike extends K8sObject {
  spec?: { backoffLimit?: number; activeDeadlineSeconds?: number };
  status?: {
    active?: number;
    failed?: number;
    succeeded?: number;
    completionTime?: string;
    conditions?: Condition[];
  };
}

interface EventLike extends K8sObject {
  reason?: string;
  message?: string;
  type?: string;
  involvedObject?: { uid?: string; name?: string };
  lastTimestamp?: string;
  eventTime?: string;
}

function isTerminating(o: K8sObject): boolean {
  return !!o.metadata?.deletionTimestamp || (o as { status?: { phase?: string } }).status?.phase === 'Terminating';
}

/** Runs `fn` over `items`, at most `limit` at a time. */
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async() => {
    while (next < items.length) {
      const item = items[next++];

      await fn(item);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function eventTime(e: EventLike): number {
  const t = e.lastTimestamp || e.eventTime || e.metadata?.creationTimestamp;

  return t ? Date.parse(t) || 0 : 0;
}

/**
 * Where runs of 0.3 lived (and the fixed-name objects of versions before 0.2). New runs never use
 * it; cleanup still sweeps it.
 */
export const OLD_LAYOUT_NAMESPACE = 'cattle-system';
/** Every run gets its own namespace `support-bundle-<id>`. */
export const RUN_NAMESPACE_PREFIX = 'support-bundle-';
/** A run namespace: `support-bundle-<id>`; the id is the run id (lowercase letters and digits). */
export const RUN_NAMESPACE_RE = /^support-bundle-([a-z0-9]+)$/;
/** A run's ClusterRole and ClusterRoleBinding: `support-bundle-manager-<id>`. */
export const RUN_RBAC_RE = /^support-bundle-manager-([a-z0-9]+)$/;

/** The run id of a run namespace name, or `undefined` for any other name. */
export function runIdOfNamespace(name: string | undefined): string | undefined {
  return RUN_NAMESPACE_RE.exec(name || '')?.[1];
}

/** Name of the run's Secret holding the access token: `support-bundle-token-<id>`. */
export const TOKEN_SECRET_PREFIX = 'support-bundle-token-';
/** Header the manager accepts the access token in. */
export const TOKEN_HEADER = 'X-Support-Bundle-Token';
/** Pod Security labels of a run namespace: the node agents need hostPID and a hostPath mount. */
export const PSA_LABELS: Record<string, string> = {
  'pod-security.kubernetes.io/enforce': 'privileged',
  'pod-security.kubernetes.io/audit':   'privileged',
  'pod-security.kubernetes.io/warn':    'privileged',
};
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by';
export const MANAGED_BY = 'support-bundle-extension';
/** Run objects this young may be a start in progress (of another dialog): no sweep removes them. */
export const START_GRACE_MS = 5 * 60 * 1000;
/** Parallel requests of the per-group (non-aggregated) API discovery. */
export const DISCOVERY_CONCURRENCY = 8;
/**
 * The manager's rights in its own namespace: the node agent DaemonSet, and reading the pods (its
 * own, the agents'). Nothing for Secrets.
 */
export const RUN_ROLE_RULES = [
  {
    apiGroups: ['apps'], resources: ['daemonsets'], verbs: ['create', 'delete', 'get', 'list']
  },
  {
    apiGroups: [''], resources: ['pods'], verbs: ['get', 'list']
  },
];
/**
 * Verbs of the manager's read access. No `watch`: the manager only gets and lists (no informers in
 * support-bundle-kit's pkg/manager), and a watch would stream every later change for as long as
 * the run lives.
 */
export const READ_VERBS = ['get', 'list'];
export const APP_LABEL = 'support-bundle-manager';
export const AGENT_APP_LABEL = 'support-bundle-agent';
export const RUN_LABEL = 'rancher/supportbundle';
/** Marks every object this extension creates, so cleanup can find leftovers of earlier runs. */
export const CREATED_BY_LABEL = 'support-bundle-extension.cattle.io/managed';
/** Prefixes of per-run names. */
export const MANAGER_PREFIX = 'supportbundle-manager-';
export const RBAC_PREFIX = 'support-bundle-manager-';
export const BUNDLE_PREFIX = 'rancher-bundle-';
/** Name the manager gives the agent DaemonSet: `supportbundle-agent-<bundle name>`. */
export const AGENT_DS_PREFIX = 'supportbundle-agent-';

/** Fixed names used by versions before 0.2; removed by cleanup when they are recognisably ours. */
export const LEGACY_NAME = 'supportbundle-manager-rke2';
export const LEGACY_RBAC_NAME = 'support-bundle-manager';

/**
 * The collector image: the hardened support-bundle-kit fork (`master`, from commit 99831bd2), amd64 + arm64, pinned by digest. It carries the RKE2 / Rancher node collectors,
 * redaction and the per-run access token. Mirror it for air-gapped clusters (Advanced field, or
 * Rancher's `system-default-registry` for registry-less image names).
 */
export const DEFAULT_IMAGE = 'ghcr.io/blebleblee/support-bundle-kit:v1.1.1-dev.24-442b20fe@sha256:6715755d31a377fa5336dcc2acb27d70cdac2cc17768f33eb70df87dc2df4ad0';

/** Node conditions that make a node a bad place for the manager, even when it is Ready. */
export const BAD_NODE_CONDITIONS = ['DiskPressure', 'MemoryPressure', 'PIDPressure', 'NetworkUnavailable'];
/**
 * Taints the manager never tolerates: the node condition taints (`node.kubernetes.io/not-ready`,
 * `unreachable`, `disk-pressure`, `memory-pressure`, `pid-pressure`, `network-unavailable`,
 * `unschedulable`). Tolerating them is how the manager landed on a node with DiskPressure and was
 * evicted at once. Without them, a manager on a node that goes away is evicted after the default
 * five minutes and the Job starts a new one.
 */
export const UNTOLERATED_TAINT_PREFIX = 'node.kubernetes.io/';
/** Tolerated always (also when nodes cannot be listed): control-plane and etcd-only nodes. */
export const BASE_TOLERATION_KEYS = [
  'node-role.kubernetes.io/control-plane',
  'node-role.kubernetes.io/master',
  'node-role.kubernetes.io/etcd',
  'CriticalAddonsOnly',
];
/** Manager pods the Job may start in all: one eviction or a lost node does not end the run. */
export const MANAGER_BACKOFF_LIMIT = 2;

/**
 * Our defaults. Harvester ships support-bundle-timeout 10, -expiration 30 and
 * -node-collection-timeout 30 (minutes). Its 10 minutes are shorter than its own node timeout, so
 * the timeout here is 50: the node timeout plus room for the cluster resources and packaging.
 */
export const DEFAULT_TIMEOUT_MINUTES = 50;
export const DEFAULT_EXPIRATION_MINUTES = 30;
/** Seconds a run may live before the manager is stopped, ready or not (collection + download time). */
export const RUN_DEADLINE_SECONDS = (DEFAULT_TIMEOUT_MINUTES + DEFAULT_EXPIRATION_MINUTES) * 60;
/** Seconds a stopped Job (and everything it owns) is kept before Kubernetes deletes it. */
export const FINISHED_TTL_SECONDS = 10 * 60;
export const DEFAULT_NODE_TIMEOUT_MINUTES = 30;
export const DEFAULT_NODE_TIMEOUT = `${ DEFAULT_NODE_TIMEOUT_MINUTES }m`;
/** The kit gives supportconfig up to 1800 s per node; node collection must outlast that. */
export const SUPPORTCONFIG_NODE_TIMEOUT_MINUTES = 35;
export const SUPPORTCONFIG_NODE_TIMEOUT = `${ SUPPORTCONFIG_NODE_TIMEOUT_MINUTES }m`;
/** How long a finished bundle can be kept at most, counted from the start of the run. */
export const MAX_DEADLINE_SECONDS = 6 * 60 * 60;

/**
 * The Job's `activeDeadlineSeconds`: timeout plus expiration, at most `MAX_DEADLINE_SECONDS`.
 * Missing or non-positive values take their defaults.
 */
export function runDeadlineSeconds(timeoutMinutes?: number, expirationMinutes?: number): number {
  const pick = (v: number | undefined, d: number) => (v && v > 0 && Number.isFinite(v) ? Math.floor(v) : d);

  return Math.min((pick(timeoutMinutes, DEFAULT_TIMEOUT_MINUTES) + pick(expirationMinutes, DEFAULT_EXPIRATION_MINUTES)) * 60, MAX_DEADLINE_SECONDS);
}

/** The timeout must outlast the node timeout by this much: cluster collection and packaging. */
export const TIMEOUT_MARGIN_MINUTES = 5;
/** Least time a finished bundle stays for download within `MAX_DEADLINE_SECONDS`. */
export const MIN_EXPIRATION_MINUTES = 5;

export interface TimeCheck {
  /** `timeoutBelowNode`: the timeout ends before node collection can; `timeoutTooLong`: no time is left to download. */
  error?: 'timeoutBelowNode' | 'timeoutTooLong';
  /** The least timeout that fits the node timeout. */
  minTimeout: number;
  /** The largest timeout that leaves `MIN_EXPIRATION_MINUTES` for the download. */
  maxTimeout: number;
  /** Set when timeout plus expiration exceed the maximum: the minutes actually kept for download. */
  keptMinutes?: number;
}

/**
 * Checks the dialog's minutes against each other. Missing values take their defaults; with
 * supportconfig the node timeout is at least `SUPPORTCONFIG_NODE_TIMEOUT_MINUTES`.
 */
export function checkTimes(timeoutMinutes?: number | null, expirationMinutes?: number | null, nodeTimeoutMinutes?: number | null, supportconfig = false): TimeCheck {
  const pick = (v: number | null | undefined, d: number) => (v && v > 0 && Number.isFinite(v) ? Math.floor(v) : d);
  const timeout = pick(timeoutMinutes, DEFAULT_TIMEOUT_MINUTES);
  const expiration = pick(expirationMinutes, DEFAULT_EXPIRATION_MINUTES);
  const node = Math.max(pick(nodeTimeoutMinutes, DEFAULT_NODE_TIMEOUT_MINUTES), supportconfig ? SUPPORTCONFIG_NODE_TIMEOUT_MINUTES : 0);
  const maxMinutes = MAX_DEADLINE_SECONDS / 60;
  const out: TimeCheck = { minTimeout: node + TIMEOUT_MARGIN_MINUTES, maxTimeout: maxMinutes - MIN_EXPIRATION_MINUTES };

  if (timeout < out.minTimeout) {
    out.error = 'timeoutBelowNode';
  } else if (timeout > out.maxTimeout) {
    out.error = 'timeoutTooLong';
  } else if (timeout + expiration > maxMinutes) {
    out.keptMinutes = maxMinutes - timeout;
  }

  return out;
}

/** Harvester settings that hold the support bundle defaults of its own dialog. */
export const HARVESTER_SETTINGS = {
  timeout:     'support-bundle-timeout',
  expiration:  'support-bundle-expiration',
  nodeTimeout: 'support-bundle-node-collection-timeout',
  namespaces:  'support-bundle-namespaces',
};

/** Defaults read from a Harvester cluster's settings; each only when set to something usable. */
export interface HarvesterDefaults {
  timeoutMinutes?: number;
  expirationMinutes?: number;
  nodeTimeoutMinutes?: number;
  namespaces?: string[];
}

/** True for an absolute http(s) URL. */
export function isHttpUrl(value: string): boolean {
  try {
    const u = new URL((value || '').trim());

    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch {
    return false;
  }
}

/** An env value taken literally: Kubernetes expands `$(VAR)` in env values unless written `$$(VAR)`. */
export function literalEnv(value: string): string {
  return value.replace(/\$/g, '$$$$');
}
/** What one "keep it longer" adds. */
export const EXTEND_SECONDS = 60 * 60;

/**
 * Namespaces of commonly installed apps; collected whenever they exist, because they are often
 * where the problem is (monitoring, logging, storage, Harvester).
 */
export const APP_NAMESPACES = [
  'cattle-monitoring-system',
  'cattle-logging-system',
  'longhorn-system',
  'cattle-neuvector-system',
  'cattle-gatekeeper-system',
  'cattle-istio-system',
  'cattle-elemental-system',
  'harvester-system',
];
/**
 * The collector's opt-in behaviour this extension relies on. support-bundle-kit keeps upstream's
 * defaults (as Harvester and Longhorn use it) and turns each of these on only when asked:
 * redaction and the secret scan, Rancher credential exclusions, the generic node collectors with a
 * hardened agent, agents only on healthy nodes, removal of the run at its deadline, a failing exit
 * when stopped early, and bounds on pod logs, list calls and node uploads.
 */
export const COLLECTOR_OPTIONS = [
  '--redact',
  '--secret-scan',
  '--exclude-rancher-credentials',
  '--node-collectors=auto',
  '--agent-hardened',
  '--node-targeting',
  '--self-cleanup',
  '--strict-exit',
  '--skip-unready-node-pods',
  '--init-container-logs',
  '--pod-log-timeout=20m',
  '--pod-log-stream-timeout=2m',
  '--pod-log-limit-bytes=104857600',
  '--pod-log-tail-lines=500000',
  '--list-request-timeout=60s',
  '--list-resource-timeout=5m',
  '--node-bundle-max-bytes=2147483648',
  '--node-upload-budget-bytes=8589934592',
];

/** Limit for a single API call through the Rancher proxy. */
/** Above this many Ready nodes the manager affinity falls back to the Linux label only. */
export const MAX_AFFINITY_NODES = 100;
export const REQUEST_TIMEOUT_MS = 30000;
/** The manager's ephemeral-storage request; its output emptyDir is capped at 10Gi. */
export const MANAGER_DISK_REQUEST = '1Gi';

/** Collected on every cluster. */
export const BASE_NAMESPACES = [
  'default',
  'kube-system',
  'cattle-system',
  'cattle-fleet-system',
  'cattle-impersonation-system',
  'cert-manager',
];

/** Additionally collected on the Rancher management (`local`) cluster. */
export const LOCAL_CLUSTER_NAMESPACES = [
  'cattle-fleet-local-system',
  'cattle-fleet-clusters-system',
  'fleet-default',
  'fleet-local',
  'cattle-global-data',
  'cattle-provisioning-capi-system',
  'cattle-capi-system',
  'cattle-turtles-system',
  'cattle-ui-plugin-system',
  'cattle-resources-system',
  // Rancher before 2.6 (the collector no longer adds it by itself).
  'rancher-operator-system',
  'local',
];

/** Rancher cluster namespaces on the management cluster (`c-xxxxx`, `c-m-xxxxxxxx`). */
const RANCHER_CLUSTER_NS = /^c-(m-)?[a-z0-9]{5,8}$/;

/** A valid namespace name (RFC 1123 label). */
export const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/**
 * Resources that hold credentials in clear text, or rendered manifests that may embed them.
 * Core Secrets are always excluded by the manager itself.
 */
export const EXCLUDED_RESOURCES = [
  'tokens.management.cattle.io',
  'clusterregistrationtokens.management.cattle.io',
  'samltokens.management.cattle.io',
  // Auth provider configuration (LDAP service account passwords, OIDC/SAML client secrets on
  // versions that kept them inline).
  'authconfigs.management.cattle.io',
  // Users held the password hash in the object before Rancher 2.12.
  'users.management.cattle.io',
  // RKE1 node templates (before 2.12) could hold cloud driver credentials.
  'nodetemplates.management.cattle.io',
  // Per-user data: group memberships and extra attributes from the auth provider, UI preferences.
  'userattributes.management.cattle.io',
  'preferences.management.cattle.io',
  // OIDC provider clients (Rancher as an identity provider).
  'oidcclients.management.cattle.io',
  'tokens.ext.cattle.io',
  // A second view of the core events, which are collected; the collector keeps it by default.
  'events.events.k8s.io',
  'kubeconfigs.ext.cattle.io',
  'cloudcredentials.ext.cattle.io',
  'contents.fleet.cattle.io',
  'clusterregistrationtokens.fleet.cattle.io',
];

/**
 * Core (`""` group) resources the manager may read. Listed explicitly so the role grants no
 * Secrets, no `nodes/proxy` (kubelet API) and no `pods/exec|attach|portforward` (which are
 * authorised as `get` over WebSocket on some Kubernetes versions).
 */
export const CORE_READ_RESOURCES = [
  'pods', 'pods/log', 'nodes', 'events', 'configmaps', 'services', 'endpoints', 'namespaces',
  'persistentvolumes', 'persistentvolumeclaims', 'serviceaccounts', 'replicationcontrollers',
  'resourcequotas', 'limitranges', 'podtemplates', 'componentstatuses',
];

/**
 * API groups that only serve subresources such as VM consoles; `*` there would grant console and
 * VNC access, and they hold nothing to collect.
 */
export const SUBRESOURCE_ONLY_GROUPS = ['subresources.kubevirt.io', 'upload.cdi.kubevirt.io'];

/** Waiting reasons that will not fix themselves; the UI stops and shows them. */
const FATAL_WAITING_REASONS = ['ErrImagePull', 'ImagePullBackOff', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError', 'CrashLoopBackOff'];

/**
 * Public registries a `system-default-registry` may name without mirroring anything: Rancher sets
 * them to pick a public source for its own images, which does not carry the collector image. The
 * default image is not moved there.
 */
export const PUBLIC_REGISTRIES = ['registry.rancher.com', 'registry.suse.com', 'docker.io', 'index.docker.io', 'registry-1.docker.io'];

/** Prefixes `image` with Rancher's `system-default-registry` unless it already names a registry. */
export function resolveImage(image: string = DEFAULT_IMAGE, registry?: string): string {
  const img = (image || DEFAULT_IMAGE).trim();
  const reg = (registry || '').trim().replace(/\/+$/, '');

  if (!reg) {
    return img;
  }
  // The default image names its build registry; an air-gapped mirror keeps the same repository path.
  if (img === DEFAULT_IMAGE) {
    return PUBLIC_REGISTRIES.includes(reg.toLowerCase()) ? img : `${ reg }/${ imagePath(img) }`;
  }

  return imagePath(img) === img ? `${ reg }/${ img }` : img;
}

/** True when the default image is moved to the `system-default-registry` (an air-gapped mirror). */
export function isRegistryRewrite(registry?: string): boolean {
  return resolveImage(DEFAULT_IMAGE, registry) !== DEFAULT_IMAGE;
}

/** `image` without its registry host, if it names one. */
export function imagePath(image: string): string {
  const first = image.split('/')[0];
  const hasRegistry = image.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');

  return hasRegistry ? image.slice(first.length + 1) : image;
}

/** Seconds in a Go-style duration (`90s`, `10m`, `1h30m`), or `undefined` when it is not one. */
export function durationSeconds(value: string): number | undefined {
  const v = (value || '').trim();

  if (!/^(\d+(\.\d+)?(h|m|s))+$/.test(v)) {
    return undefined;
  }
  const unit: Record<string, number> = {
    h: 3600, m: 60, s: 1
  };
  let total = 0;

  v.replace(/(\d+(?:\.\d+)?)(h|m|s)/g, (_m, n: string, u: string) => {
    total += parseFloat(n) * unit[u];

    return '';
  });

  return total;
}

/** The node timeout for a run: with supportconfig at least `SUPPORTCONFIG_NODE_TIMEOUT`. */
export function effectiveNodeTimeout(value: string | undefined, supportconfig: boolean): string {
  const wanted = (value || '').trim() || DEFAULT_NODE_TIMEOUT;

  if (!supportconfig) {
    return wanted;
  }
  const min = durationSeconds(SUPPORTCONFIG_NODE_TIMEOUT) || 0;
  const given = durationSeconds(wanted);

  return given !== undefined && given >= min ? wanted : SUPPORTCONFIG_NODE_TIMEOUT;
}

/** Entries of `names` that are not valid namespace names. */
export function invalidNamespaces(names: string[]): string[] {
  return names.map((n) => n.trim()).filter((n) => !!n && !NAMESPACE_RE.test(n));
}

/** Namespaces to collect for a cluster, limited to those that exist when `existing` is known. */
export function computeNamespaces(clusterId: string, extra: string[] = [], existing?: string[]): string[] {
  const wanted = [...BASE_NAMESPACES];
  const isLocal = clusterId === 'local';

  if (isLocal) {
    wanted.push(...LOCAL_CLUSTER_NAMESPACES);
    (existing || []).filter((ns) => RANCHER_CLUSTER_NS.test(ns)).forEach((ns) => wanted.push(ns));
  }
  // App namespaces only when we know they exist; unknown means not asked for.
  if (existing) {
    wanted.push(...APP_NAMESPACES);
  }

  const out = new Set<string>();
  const exists = existing ? new Set(existing) : undefined;

  wanted.forEach((ns) => {
    if (!exists || exists.has(ns)) {
      out.add(ns);
    }
  });
  // Always keep the core namespaces and Rancher's own, and whatever the user picked.
  out.add('default');
  out.add('kube-system');
  out.add('cattle-system');
  extra.map((ns) => ns.trim()).filter((ns) => NAMESPACE_RE.test(ns)).forEach((ns) => out.add(ns));

  return Array.from(out);
}

/**
 * The cluster's (or the collector's) own words from whatever shell's `request` action rejected
 * with. Empty when there are none; the UI then shows only its translated sentence.
 */
export function errorText(err: unknown): string {
  if (!err) {
    return '';
  }
  if (typeof err === 'string') {
    return err;
  }
  if (err instanceof BundleError) {
    return err.detail || '';
  }
  const e = err as { message?: string; data?: { message?: string }; _statusText?: string; _status?: number; status?: number };
  const msg = e.message || e.data?.message || e._statusText;
  const code = e._status ?? e.status;

  if (msg && code) {
    return `${ msg } (HTTP ${ code })`;
  }
  if (msg) {
    return msg;
  }
  if (code) {
    return `HTTP ${ code }`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  try {
    return JSON.stringify(err) ?? '';
  } catch {
    return '';
  }
}

/**
 * True when an admission webhook could not be called (Rancher's `rancher.cattle.io` webhook is down
 * or unreachable). Its configuration fails closed, so the API server refuses the request with a 500
 * "Internal error occurred: failed calling webhook ...".
 */
export function isWebhookUnavailable(err: unknown): boolean {
  const text = errorText(err);

  return /failed calling webhook/i.test(text) || (statusOf(err) === 500 && /rancher\.cattle\.io/i.test(text) && /webhook/i.test(text));
}

/** True when an admission webhook (not RBAC) denied a request, e.g. Rancher's Pod Security label check. */
export function isWebhookDenial(err: unknown): boolean {
  return /admission webhook .* denied the request/i.test(errorText(err));
}

function statusOf(err: unknown): number | undefined {
  const e = err as { _status?: number; status?: number; response?: { status?: number } } | undefined;

  return e?._status ?? e?.status ?? e?.response?.status;
}

function isTrue(conds: Condition[] | undefined, type: string): boolean {
  return !!conds?.some((c) => c.type === type && c.status === 'True');
}

/** Random, URL-safe run token. */
function randomToken(): string {
  const bytes = new Uint8Array(16);

  globalThis.crypto.getRandomValues(bytes);

  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Short random suffix that keeps run names unique even when two runs start in the same ms. */
function runId(): string {
  const bytes = new Uint8Array(2);

  globalThis.crypto.getRandomValues(bytes);

  return `${ Date.now().toString(36) }${ Array.from(bytes, (b) => (b % 36).toString(36)).join('') }`;
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** HTTP statuses that resolve to `undefined` instead of throwing. */
  allow?: number[];
}

export class BundleManagerClient {
  private clusterId: string;
  private store: RequestStore;
  private storeName: string;
  /** Bundle name (and run label value) of the run this client started. */
  public bundleName = '';
  /** Per-run secret the manager requires for the bundle and node uploads. */
  public accessToken = '';
  /** Set by a start whose API discovery failed entirely: the manager may read core resources only. */
  public discoveryFailed = false;
  private id = '';
  private jobUid = '';
  private namespaceUid = '';
  private roleUid = '';
  /** Names the run namespace the access check asks about before a run exists. */
  private probeId = runId();
  /** Limit per API call; overridable in tests. */
  public requestTimeoutMs = REQUEST_TIMEOUT_MS;

  /**
   * @param storeName - Vuex store whose `request` action is used. `management` is always loaded,
   *   whichever cluster the user is browsing; the URLs are absolute, so the store only adds auth.
   */
  constructor(clusterId: string, store: RequestStore, storeName = 'management') {
    if (!clusterId) {
      throw new Error('No cluster selected');
    }
    this.clusterId = clusterId;
    this.store = store;
    this.storeName = storeName;
  }

  private get k8sBase(): string {
    return `/k8s/clusters/${ encodeURIComponent(this.clusterId) }`;
  }

  /** This run's own namespace, `support-bundle-<id>`. */
  public get namespace(): string {
    return `${ RUN_NAMESPACE_PREFIX }${ this.id || this.probeId }`;
  }

  /** Name of this run's Job and Service. */
  public get managerName(): string {
    return `${ MANAGER_PREFIX }${ this.id }`;
  }

  private get rbacName(): string {
    return `${ RBAC_PREFIX }${ this.id }`;
  }

  private get tokenSecretName(): string {
    return `${ TOKEN_SECRET_PREFIX }${ this.id }`;
  }

  public get proxyBase(): string {
    return `${ this.k8sBase }/api/v1/namespaces/${ this.namespace }/services/http:${ this.managerName }:8080/proxy`;
  }

  /**
   * Streams the bundle; usable as a plain link (cookie-authenticated through Rancher). The token
   * travels in the query string because a plain `<a download>` cannot send headers; it is per run
   * and stops working when the run is removed.
   */
  public get downloadUrl(): string {
    return `${ this.proxyBase }/bundle${ this.accessToken ? `?token=${ encodeURIComponent(this.accessToken) }` : '' }`;
  }

  private ownLabels(): Record<string, string> {
    return {
      app: APP_LABEL, [RUN_LABEL]: this.bundleName, [CREATED_BY_LABEL]: 'true', [MANAGED_BY_LABEL]: MANAGED_BY
    };
  }

  private async rawRequest(url: string, options: RequestOptions = {}): Promise<unknown> {
    const method = options.method || 'GET';
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    };

    try {
      return await this.store.dispatch(`${ this.storeName }/request`, {
        url,
        method,
        headers,
        data:                 options.body,
        // A broken tunnel to a downstream cluster must not hang the dialog.
        timeout:              this.requestTimeoutMs,
        // A 401 from the target cluster must not log the user out of Rancher.
        redirectUnauthorized: false
      });
    } catch (e: unknown) {
      const code = statusOf(e);

      if (code !== undefined && options.allow?.includes(code)) {
        return undefined;
      }
      if (isWebhookUnavailable(e)) {
        throw new BundleError('webhook', `${ method } ${ url.replace(this.k8sBase, '') }: ${ errorText(e) }`);
      }
      if (code === 403) {
        throw new BundleError('forbidden', `${ method } ${ url.replace(this.k8sBase, '') }: ${ errorText(e) }`);
      }
      throw new BundleError('request', `${ method } ${ url.replace(this.k8sBase, '') }: ${ errorText(e) }`);
    }
  }

  private request(path: string, options: RequestOptions = {}): Promise<unknown> {
    return this.rawRequest(`${ this.k8sBase }${ path }`, options);
  }

  /** Deletes with background propagation; `uid` makes the delete fail if the object was replaced. */
  private del(path: string, uid?: string, allow: number[] = [404]): Promise<unknown> {
    return this.request(path, {
      method: 'DELETE',
      body:   {
        kind:              'DeleteOptions',
        apiVersion:        'v1',
        propagationPolicy: 'Background',
        ...(uid ? { preconditions: { uid } } : {})
      },
      // 409: the uid precondition failed (the object was replaced meanwhile), or a namespace that
      // is already being deleted.
      allow: uid ? [...allow, 409] : allow
    });
  }

  /**
   * Deletes one of this run's cluster-scoped objects. Without a known uid (the create's answer was
   * lost), only when the object carries this run's label, so a name collision never deletes
   * something that is not ours.
   */
  private async delOwn(path: string, uid: string): Promise<void> {
    if (uid) {
      await this.del(path, uid);

      return;
    }
    const obj = await this.request(path, { allow: [404] }) as K8sObject | undefined;
    const labels = obj?.metadata?.labels || {};

    if (obj && labels[CREATED_BY_LABEL] === 'true' && labels[RUN_LABEL] === this.bundleName && !obj.metadata?.deletionTimestamp) {
      await this.del(path, obj.metadata?.uid);
    }
  }

  private async list<T = K8sObject>(path: string, labelSelector?: string): Promise<T[] | undefined> {
    const q = labelSelector ? `?labelSelector=${ encodeURIComponent(labelSelector) }` : '';
    const res = await this.request(`${ path }${ q }`, { allow: [404] }) as K8sList<T> | undefined;

    return res ? (res.items || []) : undefined;
  }

  /**
   * The support bundle defaults of a Harvester cluster (its `harvesterhci.io` settings), or
   * `undefined` when the cluster is not Harvester or the settings cannot be read.
   */
  public async harvesterDefaults(): Promise<HarvesterDefaults | undefined> {
    let items: Array<K8sObject & { value?: string; default?: string }> | undefined;

    try {
      items = await this.list('/apis/harvesterhci.io/v1beta1/settings');
    } catch {
      return undefined;
    }
    if (!items) {
      return undefined;
    }
    const raw = (name: string) => {
      const s = items?.find((i) => i.metadata?.name === name);

      return (s?.value || s?.default || '').trim();
    };
    // 0 means "no limit" in Harvester; our run always has one, so it keeps our default.
    const minutes = (name: string) => {
      const n = Number(raw(name));

      return Number.isInteger(n) && n >= 1 ? n : undefined;
    };
    const namespaces = raw(HARVESTER_SETTINGS.namespaces).split(',').map((n) => n.trim()).filter((n) => !!n);

    return {
      timeoutMinutes:     minutes(HARVESTER_SETTINGS.timeout),
      expirationMinutes:  minutes(HARVESTER_SETTINGS.expiration),
      nodeTimeoutMinutes: minutes(HARVESTER_SETTINGS.nodeTimeout),
      namespaces:         namespaces.length ? namespaces : undefined,
    };
  }

  /** Names of the cluster's namespaces, or `undefined` when they cannot be listed. */
  public async listNamespaces(): Promise<string[] | undefined> {
    try {
      const items = await this.list('/api/v1/namespaces');

      return items?.map((ns) => ns.metadata?.name || '').filter((n) => !!n);
    } catch {
      return undefined;
    }
  }

  /**
   * Asks the cluster whether the user may start a collection: create and delete the run's
   * namespace and cluster RBAC, create the namespaced objects in the (future) run namespace, reach
   * the manager through the service proxy, and grant the collector its permissions (by holding
   * them, or with `escalate` and `bind`). In practice that means cluster owner / admin.
   * `missing` lists the failed checks by id; the dialog translates them.
   */
  public async checkAccess(): Promise<AccessCheck> {
    const ns = this.namespace;
    const rbac = 'rbac.authorization.k8s.io';
    const attrs = (verb: string, group: string, resource: string, namespace?: string, subresource?: string): Record<string, string> => ({
      verb, group, resource, ...(namespace ? { namespace } : {}), ...(subresource ? { subresource } : {})
    });
    const all = (a: Record<string, string>) => [[a]];
    const checks: Array<{ id: AccessCheckId; anyOf: Array<Array<Record<string, string>>> }> = [
      { id: 'createNamespaces', anyOf: all(attrs('create', '', 'namespaces')) },
      { id: 'deleteNamespaces', anyOf: all(attrs('delete', '', 'namespaces')) },
      { id: 'createJobs', anyOf: all(attrs('create', 'batch', 'jobs', ns)) },
      { id: 'patchJobs', anyOf: all(attrs('patch', 'batch', 'jobs', ns)) },
      { id: 'createSecrets', anyOf: all(attrs('create', '', 'secrets', ns)) },
      { id: 'createServiceAccounts', anyOf: all(attrs('create', '', 'serviceaccounts', ns)) },
      { id: 'createServices', anyOf: all(attrs('create', '', 'services', ns)) },
      { id: 'createRoles', anyOf: all(attrs('create', rbac, 'roles', ns)) },
      { id: 'createRoleBindings', anyOf: all(attrs('create', rbac, 'rolebindings', ns)) },
      { id: 'proxyServices', anyOf: all(attrs('get', '', 'services', ns, 'proxy')) },
      { id: 'createClusterRoles', anyOf: all(attrs('create', rbac, 'clusterroles')) },
      { id: 'deleteClusterRoles', anyOf: all(attrs('delete', rbac, 'clusterroles')) },
      { id: 'createClusterRoleBindings', anyOf: all(attrs('create', rbac, 'clusterrolebindings')) },
      { id: 'deleteClusterRoleBindings', anyOf: all(attrs('delete', rbac, 'clusterrolebindings')) },
      // Rancher's webhook lets only users with `updatepsa` on projects set Pod Security labels on a
      // namespace, and the run namespace has them. The webhook asks the cluster it runs on, so do we.
      { id: 'updatePsa', anyOf: all(attrs('updatepsa', 'management.cattle.io', 'projects')) },
      {
        // RBAC lets a user grant only what they hold, unless they may escalate and bind.
        id:    'grantRead',
        anyOf: [
          [attrs('get', '*', '*'), attrs('list', '*', '*'), attrs('watch', '*', '*'), attrs('create', 'apps', 'daemonsets', ns), attrs('delete', 'apps', 'daemonsets', ns)],
          [attrs('escalate', rbac, 'clusterroles'), attrs('bind', rbac, 'clusterroles'), attrs('escalate', rbac, 'roles', ns), attrs('bind', rbac, 'roles', ns)],
        ]
      },
    ];
    const unique = new Map<string, Record<string, string>>();

    checks.forEach((c) => c.anyOf.forEach((set) => set.forEach((a) => unique.set(JSON.stringify(a), a))));

    try {
      const keys = Array.from(unique.keys());
      const results = await Promise.all(keys.map((k) => this.request('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
        method: 'POST',
        body:   {
          apiVersion: 'authorization.k8s.io/v1',
          kind:       'SelfSubjectAccessReview',
          spec:       { resourceAttributes: unique.get(k) }
        }
      }) as Promise<{ status?: { allowed?: boolean } }>));
      const allowed = new Map(keys.map((k, i) => [k, !!results[i]?.status?.allowed]));
      const missing = checks
        .filter((c) => !c.anyOf.some((set) => set.every((a) => allowed.get(JSON.stringify(a)))))
        .map((c) => c.id);

      return { allowed: missing.length === 0, missing };
    } catch {
      return { allowed: undefined, missing: [] };
    }
  }

  /**
   * Collections of this extension that are still running: an active Job of a run namespace that is
   * not terminating (and old-layout runs in `cattle-system`). A run whose Job is gone is not
   * running, even when its namespace is left (its delete failed and the collector was stopped).
   * A start creates its Job right after its namespace, so the window in which another dialog's
   * busy check misses it is one request; the sweep keeps such a young namespace anyway.
   */
  public async activeRuns(): Promise<Array<{ name: string; bundleName: string; startedAt?: string }>> {
    const sel = `${ CREATED_BY_LABEL }=true`;
    const [jobs, namespaces] = await Promise.all([
      this.list<JobLike>('/apis/batch/v1/jobs', sel),
      this.list<K8sObject>('/api/v1/namespaces', sel),
    ]);
    // Labels alone prove nothing (anyone who may create a Job somewhere can set them): a run is a
    // namespace `support-bundle-<id>` labelled as ours, holding the Job `<manager prefix><id>` of
    // bundle `rancher-bundle-<id>`. Runs of 0.3 in cattle-system keep their old name rule.
    const nsList = (namespaces || []).filter((n) => {
      const id = runIdOfNamespace(n.metadata?.name);

      return !!id && n.metadata?.labels?.[CREATED_BY_LABEL] === 'true' && n.metadata?.labels?.[RUN_LABEL] === `${ BUNDLE_PREFIX }${ id }`;
    });
    const runNamespaces = new Set(nsList.map((n) => n.metadata?.name || ''));
    const ownJob = (j: JobLike) => {
      const ns = j.metadata?.namespace || '';
      const name = j.metadata?.name || '';
      const run = j.metadata?.labels?.[RUN_LABEL] || '';

      if (ns === OLD_LAYOUT_NAMESPACE) {
        return name.startsWith(MANAGER_PREFIX) && run.startsWith(BUNDLE_PREFIX);
      }
      const id = runIdOfNamespace(ns);

      return !!id && runNamespaces.has(ns) && name === `${ MANAGER_PREFIX }${ id }` && run === `${ BUNDLE_PREFIX }${ id }`;
    };
    const ownJobs = (jobs || []).filter(ownJob);
    const terminating = new Set(nsList.filter((n) => isTerminating(n)).map((n) => n.metadata?.name || ''));

    return ownJobs
      .filter((j) => !terminating.has(j.metadata?.namespace || ''))
      .filter((j) => !j.metadata?.deletionTimestamp && !j.status?.completionTime && !isTrue(j.status?.conditions, 'Failed') && !isTrue(j.status?.conditions, 'Complete'))
      .map((j) => ({
        name:       j.metadata?.name || '',
        bundleName: j.metadata?.labels?.[RUN_LABEL] || '',
        startedAt:  j.metadata?.creationTimestamp
      }));
  }

  /**
   * Ready, schedulable Linux nodes without pressure or network trouble, and the taint keys among
   * them the manager must tolerate; `undefined` when nodes cannot be listed.
   */
  private async readyNodes(): Promise<NodeCandidates | undefined> {
    try {
      const nodes = await this.list<NodeLike>('/api/v1/nodes');

      if (!nodes) {
        return undefined;
      }
      // What keeps each node out, in the cluster's own terms (condition names, `unschedulable`).
      const problems = nodes.map((n) => {
        const why = [
          ...(isTrue(n.status?.conditions, 'Ready') ? [] : ['NotReady']),
          ...(n.spec?.unschedulable ? ['unschedulable'] : []),
          ...BAD_NODE_CONDITIONS.filter((c) => isTrue(n.status?.conditions, c)),
          ...((n.metadata?.labels?.['kubernetes.io/os'] || 'linux') === 'linux' ? [] : [n.metadata?.labels?.['kubernetes.io/os'] || '']),
        ];

        return `${ n.metadata?.name || '?' }: ${ why.join(', ') }`;
      });
      const good = nodes
        .filter((n) => isTrue(n.status?.conditions, 'Ready') && !n.spec?.unschedulable)
        .filter((n) => !BAD_NODE_CONDITIONS.some((c) => isTrue(n.status?.conditions, c)))
        .filter((n) => (n.metadata?.labels?.['kubernetes.io/os'] || 'linux') === 'linux')
        .filter((n) => !!n.metadata?.name);
      const taintKeys = new Set<string>();

      good.forEach((n) => (n.spec?.taints || []).forEach((t) => {
        if (t.key && !t.key.startsWith(UNTOLERATED_TAINT_PREFIX) && t.effect !== 'PreferNoSchedule') {
          taintKeys.add(t.key);
        }
      }));

      return {
        names: good.map((n) => n.metadata?.name || ''), taintKeys: Array.from(taintKeys).sort(), problems: good.length ? [] : problems
      };
    } catch {
      return undefined;
    }
  }

  /** The manager's tolerations: control-plane/etcd, plus the custom taints of its candidate nodes. */
  public static managerTolerations(taintKeys: string[] = []): Array<Record<string, string>> {
    const keys = Array.from(new Set([...BASE_TOLERATION_KEYS, ...taintKeys])).filter((k) => !k.startsWith(UNTOLERATED_TAINT_PREFIX));

    return keys.map((key) => ({ key, operator: 'Exists' }));
  }

  /**
   * What the manager may read outside the core group: each group's listable top-level resources,
   * without subresources, without the excluded credential types, and without groups that only
   * serve subresources (KubeVirt console/VNC, CDI upload). Uses aggregated discovery (Kubernetes
   * 1.30+) when the cluster serves it, otherwise the group list and one request per group (groups
   * that do not answer are skipped). `undefined` when discovery fails entirely.
   */
  private async discover(): Promise<ApiDiscovery | undefined> {
    let res: (AggregatedDiscovery & LegacyGroupList) | undefined;

    try {
      res = await this.request('/apis', { headers: { Accept: 'application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList,application/json' } }) as AggregatedDiscovery & LegacyGroupList | undefined;
    } catch {
      return undefined;
    }
    const resources: Record<string, string[]> = {};
    const keep = (group: string, list: Array<{ name: string; verbs?: string[] }>) => {
      const names = new Set<string>();

      list.forEach((r) => {
        if (r.name && !r.name.includes('/') && r.verbs?.includes('list') && !EXCLUDED_RESOURCES.includes(`${ r.name }.${ group }`)) {
          names.add(r.name);
        }
      });
      if (group && names.size && !SUBRESOURCE_ONLY_GROUPS.includes(group)) {
        resources[group] = Array.from(names).sort();
      }
    };

    if (res?.kind === 'APIGroupDiscoveryList') {
      (res.items || []).forEach((g) => {
        const list: Array<{ name: string; verbs?: string[] }> = [];

        (g.versions || []).forEach((v) => (v.resources || []).forEach((r) => list.push({ name: r.resource || '', verbs: r.verbs })));
        keep(g.metadata?.name || '', list);
      });

      return { resources };
    }
    if (!Array.isArray(res?.groups)) {
      return undefined;
    }
    const groups = res.groups
      .map((g) => ({ name: g.name || '', version: g.preferredVersion?.groupVersion || g.versions?.[0]?.groupVersion || '' }))
      .filter((g) => !!g.name && !!g.version && !SUBRESOURCE_ONLY_GROUPS.includes(g.name));
    let answered = 0;

    await mapLimit(groups, DISCOVERY_CONCURRENCY, async(g) => {
      try {
        const list = await this.request(`/apis/${ g.version }`) as { resources?: Array<{ name?: string; verbs?: string[] }> } | undefined;

        answered++;
        keep(g.name, (list?.resources || []).map((r) => ({ name: r.name || '', verbs: r.verbs })));
      } catch {
        // A group whose API service is down: skip it, collect the rest.
      }
    });

    return groups.length && !answered ? undefined : { resources };
  }

  /**
   * Starts a new run. Refuses with `busy` while another collection runs on the cluster, unless
   * `replace` is set. Returns the bundle name.
   */
  public async startCollection(options: BundleOptions = {}): Promise<string> {
    const bad = invalidNamespaces(options.extraNamespaces || []);

    if (bad.length) {
      throw new BundleError('invalidNamespace', bad.join(', '));
    }

    const active = await this.activeRuns();

    if (active.length && !options.replace) {
      throw new BundleError('busy', active.map((r) => `${ r.bundleName || r.name }${ r.startedAt ? ` (${ r.startedAt })` : '' }`).join(', '));
    }
    // Leftovers of earlier runs (and, with `replace`, the running one).
    await this.cleanup({ allRuns: true, replace: !!options.replace });

    this.id = runId();
    this.bundleName = `${ BUNDLE_PREFIX }${ this.id }`;
    this.accessToken = randomToken();
    this.jobUid = '';
    this.namespaceUid = '';
    this.roleUid = '';
    this.discoveryFailed = false;

    if (!NAMESPACE_RE.test(this.namespace)) {
      throw new BundleError('request', `invalid run namespace ${ this.namespace }`);
    }

    const [existing, nodes, discovery] = await Promise.all([this.listNamespaces(), this.readyNodes(), this.discover()]);
    // The run's own namespace too: the manager's and agents' logs explain a partial bundle.
    const namespaces = Array.from(new Set([...computeNamespaces(this.clusterId, options.extraNamespaces || [], existing), this.namespace]));

    this.discoveryFailed = !discovery;

    // The nodes could be listed and none can run the manager: waiting for the scheduler only ends
    // in `unschedulable` ten minutes later. Nothing has been created yet.
    // (An empty node list says nothing about the nodes; the start then goes on without affinity.)
    if (nodes && !nodes.names.length && nodes.problems?.length) {
      throw new BundleError('noNode', (nodes.problems || []).slice(0, 20).join('; '));
    }

    try {
      await this.createRun({
        image:           options.image || DEFAULT_IMAGE,
        namespaces,
        nodes:           nodes?.names,
        taintKeys:       nodes?.taintKeys,
        discovery,
        debug:           options.debug ?? true,
        tolerations:     options.tolerations !== false,
        supportconfig:   !!options.supportconfig,
        nodeTimeout:     effectiveNodeTimeout(options.nodeTimeout, !!options.supportconfig),
        issueUrl:        options.issueUrl && isHttpUrl(options.issueUrl) ? options.issueUrl.trim() : undefined,
        description:     (options.description || '').trim() || undefined,
        deadlineSeconds: runDeadlineSeconds(options.timeoutMinutes, options.expirationMinutes),
      });
    } catch (e) {
      // Don't leave a half-created run behind.
      await this.cleanup().catch(() => undefined);
      throw e;
    }

    return this.bundleName;
  }

  private async createRun(params: {
    image: string; namespaces: string[]; nodes?: string[]; taintKeys?: string[]; discovery?: ApiDiscovery;
    debug: boolean; tolerations: boolean; nodeTimeout: string; supportconfig?: boolean;
    issueUrl?: string; description?: string; deadlineSeconds?: number;
  }): Promise<void> {
    const ns = this.namespace;
    const labels = this.ownLabels();

    // 1. The run's namespace. Privileged: the node agents need hostPID and a hostPath mount.
    //    Rancher's webhook validates namespace creation and fails closed: while it is down, no
    //    namespace can be created and the start fails with `webhook` (see `isWebhookUnavailable`).
    //    There is deliberately no fallback to `cattle-system`: the manager needs to create the agent
    //    DaemonSet in its namespace, and RBAC cannot stop a DaemonSet there from running as one of
    //    Rancher's own cluster-admin ServiceAccounts.
    let namespace: K8sObject;

    try {
      namespace = await this.request('/api/v1/namespaces', {
        method: 'POST',
        body:   {
          apiVersion: 'v1',
          kind:       'Namespace',
          metadata:   {
            name:   ns,
            labels: {
              [CREATED_BY_LABEL]: 'true', [RUN_LABEL]: this.bundleName, [MANAGED_BY_LABEL]: MANAGED_BY, ...PSA_LABELS
            }
          }
        }
      }) as K8sObject;
    } catch (e) {
      // Rancher's webhook refuses Pod Security labels from users without `updatepsa` on projects.
      if (e instanceof BundleError && e.code === 'forbidden' && isWebhookDenial(e.detail)) {
        throw new BundleError('psaDenied', e.detail);
      }
      throw e;
    }

    this.namespaceUid = namespace?.metadata?.uid || '';

    // 2. The Job, suspended: no pod until everything it needs exists and is owned by it. It comes
    //    right after the namespace so that another dialog's busy check sees this start.
    const job = await this.request(`/apis/batch/v1/namespaces/${ ns }/jobs`, {
      method: 'POST',
      body:   this.buildJob(params)
    }) as K8sObject;

    this.jobUid = job?.metadata?.uid || '';
    const owner = this.jobUid ? [{
      apiVersion: 'batch/v1', kind: 'Job', name: this.managerName, uid: this.jobUid, blockOwnerDeletion: false
    }] : undefined;
    const meta = (extra: Record<string, unknown> = {}) => ({
      name: this.rbacName, namespace: ns, labels, ownerReferences: owner, ...extra
    });

    // 3. The access token, out of the pod spec.
    await this.request(`/api/v1/namespaces/${ ns }/secrets`, {
      method: 'POST',
      body:   {
        apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: meta({ name: this.tokenSecretName }), stringData: { token: this.accessToken }
      }
    });

    // 4. The run's ClusterRole, owned by the namespace; it owns the ClusterRoleBinding.
    const nsOwner = this.namespaceUid ? [{
      apiVersion: 'v1', kind: 'Namespace', name: ns, uid: this.namespaceUid, blockOwnerDeletion: false
    }] : undefined;
    const role = await this.request('/apis/rbac.authorization.k8s.io/v1/clusterroles', {
      method: 'POST',
      body:   {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind:       'ClusterRole',
        metadata:   {
          name: this.rbacName, labels, ownerReferences: nsOwner
        },
        rules: [...this.readRules(params.discovery), ...this.selfCleanupRules()]
      }
    }) as K8sObject;

    this.roleUid = role?.metadata?.uid || '';
    const roleOwner = this.roleUid ? [{
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', name: this.rbacName, uid: this.roleUid, blockOwnerDeletion: false
    }] : undefined;
    const subject = [{
      kind: 'ServiceAccount', name: this.rbacName, namespace: ns
    }];

    await this.request(`/api/v1/namespaces/${ ns }/serviceaccounts`, {
      method: 'POST',
      body:   {
        apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(), automountServiceAccountToken: true
      }
    });
    await this.request('/apis/rbac.authorization.k8s.io/v1/clusterrolebindings', {
      method: 'POST',
      body:   {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind:       'ClusterRoleBinding',
        metadata:   {
          name: this.rbacName, labels, ownerReferences: roleOwner
        },
        roleRef: {
          apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: this.rbacName
        },
        subjects: subject
      }
    });
    await this.request(`/apis/rbac.authorization.k8s.io/v1/namespaces/${ ns }/roles`, {
      method: 'POST',
      body:   {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind:       'Role',
        metadata:   meta(),
        rules:      RUN_ROLE_RULES
      }
    });
    await this.request(`/apis/rbac.authorization.k8s.io/v1/namespaces/${ ns }/rolebindings`, {
      method: 'POST',
      body:   {
        apiVersion: 'rbac.authorization.k8s.io/v1',
        kind:       'RoleBinding',
        metadata:   meta(),
        roleRef:    {
          apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: this.rbacName
        },
        subjects: subject
      }
    });
    await this.request(`/api/v1/namespaces/${ ns }/services`, {
      method: 'POST',
      body:   {
        apiVersion: 'v1',
        kind:       'Service',
        metadata:   meta({ name: this.managerName }),
        spec:       {
          type:     'ClusterIP',
          selector: { app: APP_LABEL, [RUN_LABEL]: this.bundleName },
          ports:    [{
            name: 'http', port: 8080, targetPort: 8080, protocol: 'TCP'
          }]
        }
      }
    });

    // 5. Go.
    await this.request(`/apis/batch/v1/namespaces/${ ns }/jobs/${ this.managerName }`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body:    { spec: { suspend: false } }
    });
  }

  /**
   * Read-only rules: core resources listed explicitly; other groups by their discovered resources
   * (no subresources). Nothing beyond core when discovery failed.
   */
  public readRules(discovery?: ApiDiscovery): Array<Record<string, unknown>> {
    const verbs = READ_VERBS;
    const rules: Array<Record<string, unknown>> = [{
      apiGroups: [''], resources: CORE_READ_RESOURCES, verbs
    }];

    Object.keys(discovery?.resources || {}).sort().forEach((group) => {
      const resources = (discovery?.resources?.[group] || []).filter((r) => !!r && r !== '*' && !r.includes('/') && !EXCLUDED_RESOURCES.includes(`${ r }.${ group }`));

      if (group !== '*' && resources.length && !SUBRESOURCE_ONLY_GROUPS.includes(group)) {
        rules.push({
          apiGroups: [group], resources, verbs
        });
      }
    });

    return rules;
  }

  /**
   * Lets the run's ServiceAccount delete its own namespace, ClusterRole and ClusterRoleBinding, and
   * nothing else (`resourceNames`). Nothing uses it yet: it is there so the collector can remove
   * its run at the deadline (a support-bundle-kit change) after a browser crash, instead of leaving
   * the empty namespace and the cluster RBAC until the next dialog sweeps them. The ServiceAccount,
   * ClusterRole and ClusterRoleBinding share one name, which the pod knows as its
   * `spec.serviceAccountName`; the namespace is its own.
   */
  public selfCleanupRules(): Array<Record<string, unknown>> {
    const rbac = 'rbac.authorization.k8s.io';

    return [
      {
        apiGroups: [''], resources: ['namespaces'], verbs: ['delete'], resourceNames: [this.namespace]
      },
      {
        apiGroups: [rbac], resources: ['clusterroles', 'clusterrolebindings'], verbs: ['delete'], resourceNames: [this.rbacName]
      },
    ];
  }

  /** The manager Job, created suspended. Exposed for tests. */
  public buildJob(params: {
    image: string;
    namespaces: string[];
    nodes?: string[];
    taintKeys?: string[];
    debug: boolean;
    tolerations: boolean;
    nodeTimeout: string;
    supportconfig?: boolean;
    issueUrl?: string;
    description?: string;
    /** `activeDeadlineSeconds`; `RUN_DEADLINE_SECONDS` when not given. */
    deadlineSeconds?: number;
  }): K8sObject {
    const labels = this.ownLabels();
    const env: Array<{ name: string; value?: string; valueFrom?: Record<string, unknown> }> = [
      { name: 'SUPPORT_BUNDLE_NAME', value: this.bundleName },
      { name: 'SUPPORT_BUNDLE_OUTPUT_DIR', value: '/tmp/rke2-support-bundle' },
      { name: 'SUPPORT_BUNDLE_DEBUG', value: params.debug ? 'true' : 'false' },
      {
        name:      'SUPPORT_BUNDLE_MANAGER_POD_IP',
        valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'status.podIP' } }
      },
      {
        name:      'POD_NAME',
        valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.name' } }
      },
      {
        name:      'POD_NAMESPACE',
        valueFrom: { fieldRef: { apiVersion: 'v1', fieldPath: 'metadata.namespace' } }
      },
      { name: 'SUPPORT_BUNDLE_IMAGE', value: params.image },
      { name: 'SUPPORT_BUNDLE_IMAGE_PULL_POLICY', value: 'IfNotPresent' },
      { name: 'SUPPORT_BUNDLE_TARGET_NAMESPACES', value: params.namespaces.join(',') },
      { name: 'SUPPORT_BUNDLE_EXCLUDE_RESOURCES', value: EXCLUDED_RESOURCES.join(',') },
      { name: 'SUPPORT_BUNDLE_NODE_SELECTOR', value: 'kubernetes.io/os=linux' },
      { name: 'SUPPORT_BUNDLE_NODE_TIMEOUT', value: params.nodeTimeout },
      // Env only (no flag): images that don't know it simply ignore it. From the run's Secret, so
      // the token is not in the Job or pod spec.
      {
        name:      'SUPPORT_BUNDLE_ACCESS_TOKEN',
        valueFrom: { secretKeyRef: { name: this.tokenSecretName, key: 'token' } }
      },
    ];

    // Stored in the bundle's metadata. Taken literally: no `$(VAR)` expansion of user text.
    if (params.description) {
      env.push({ name: 'SUPPORT_BUNDLE_DESCRIPTION', value: literalEnv(params.description) });
    }
    if (params.issueUrl) {
      env.push({ name: 'SUPPORT_BUNDLE_ISSUE_URL', value: literalEnv(params.issueUrl) });
    }
    if (params.supportconfig) {
      // The manager reads it as the default of `--node-supportconfig` and passes it to the agents.
      env.push({ name: 'SUPPORT_BUNDLE_NODE_SUPPORTCONFIG', value: 'true' });
    }
    if (params.tolerations) {
      // An empty key with no effect tolerates every taint (control-plane, etcd NoExecute, custom).
      env.push({ name: 'SUPPORT_BUNDLE_TAINT_TOLERATION', value: ':' });
    }

    const args = [
      '/usr/bin/support-bundle-kit',
      'manager',
      '--bundlename=$(SUPPORT_BUNDLE_NAME)',
      '--manager-pod-ip=$(SUPPORT_BUNDLE_MANAGER_POD_IP)',
      '--namespaces=$(SUPPORT_BUNDLE_TARGET_NAMESPACES)',
      '--image-name=$(SUPPORT_BUNDLE_IMAGE)',
      '--image-pull-policy=$(SUPPORT_BUNDLE_IMAGE_PULL_POLICY)',
      '--outdir=$(SUPPORT_BUNDLE_OUTPUT_DIR)',
      '--exclude-resources=$(SUPPORT_BUNDLE_EXCLUDE_RESOURCES)',
      '--node-selector=$(SUPPORT_BUNDLE_NODE_SELECTOR)',
      '--node-timeout=$(SUPPORT_BUNDLE_NODE_TIMEOUT)',
      ...COLLECTOR_OPTIONS,
    ];

    if (params.tolerations) {
      args.push('--taint-toleration=$(SUPPORT_BUNDLE_TAINT_TOLERATION)');
    }
    if (params.description) {
      args.push('--description=$(SUPPORT_BUNDLE_DESCRIPTION)');
    }
    if (params.issueUrl) {
      args.push('--issue-url=$(SUPPORT_BUNDLE_ISSUE_URL)');
    }
    if (params.debug) {
      args.push('--debug');
    }

    // The manager tolerates the control-plane/etcd taints and the custom taints of the candidate
    // nodes, so it also runs on tainted control-plane-only clusters, but never the node condition
    // taints (pressure, not-ready, unreachable). Pin it to nodes that are Ready, schedulable and
    // under no pressure right now, so it never lands on a dead or full node.
    // A node field selector takes exactly one value with `In` (API validation), so each node is its
    // own term; terms are ORed. Past MAX_AFFINITY_NODES only the Linux label is required.
    const nodes = params.nodes || [];
    const affinity = nodes.length ? {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: nodes.length <= MAX_AFFINITY_NODES ? nodes.map((n) => ({
            matchFields: [{
              key: 'metadata.name', operator: 'In', values: [n]
            }]
          })) : [{
            matchExpressions: [{
              key: 'kubernetes.io/os', operator: 'In', values: ['linux']
            }]
          }]
        }
      }
    } : undefined;

    return {
      apiVersion: 'batch/v1',
      kind:       'Job',
      metadata:   {
        name: this.managerName, namespace: this.namespace, labels
      },
      spec: {
        suspend:                 true,
        // A new pod after an eviction or a lost node; the busy check and cleanup work on the Job
        // and the namespace, so the extra pods change nothing there.
        backoffLimit:            MANAGER_BACKOFF_LIMIT,
        activeDeadlineSeconds:   Math.min(params.deadlineSeconds || RUN_DEADLINE_SECONDS, MAX_DEADLINE_SECONDS),
        ttlSecondsAfterFinished: FINISHED_TTL_SECONDS,
        template:                {
          // `app` and the run label are how the kit finds its own pod and the Service its endpoint.
          metadata: { labels },
          spec:     {
            serviceAccountName:            this.rbacName,
            restartPolicy:                 'Never',
            terminationGracePeriodSeconds: 5,
            nodeSelector:                  { 'kubernetes.io/os': 'linux' },
            ...(affinity ? { affinity } : {}),
            tolerations:                   BundleManagerClient.managerTolerations(params.taintKeys),
            containers:                    [{
              name:            'manager',
              image:           params.image,
              imagePullPolicy: 'IfNotPresent',
              args,
              env,
              ports:           [{ containerPort: 8080, protocol: 'TCP' }],
              resources:       {
                // The disk request keeps the manager off nodes without room for its output.
                requests: {
                  cpu: '100m', memory: '128Mi', 'ephemeral-storage': MANAGER_DISK_REQUEST
                },
                limits: { memory: '2Gi' }
              },
              securityContext: { allowPrivilegeEscalation: false },
              volumeMounts:    [{ name: 'output', mountPath: '/tmp/rke2-support-bundle' }]
            }],
            volumes: [{ name: 'output', emptyDir: { sizeLimit: '10Gi' } }]
          }
        }
      }
    };
  }

  /**
   * Gives a finished bundle more time before the Job's deadline removes it: `EXTEND_SECONDS` more
   * than the current deadline (or than now, if that is later), at most `MAX_DEADLINE_SECONDS` after
   * the run started. Returns the new deadline (ms since epoch, by the cluster's start time) or
   * `undefined` when it is already at the maximum.
   */
  public async extendDeadline(nowMs: number = Date.now()): Promise<number | undefined> {
    const path = `/apis/batch/v1/namespaces/${ this.namespace }/jobs/${ this.managerName }`;
    const job = await this.request(path) as JobLike & { status?: { startTime?: string } };
    const start = Date.parse(job?.status?.startTime || job?.metadata?.creationTimestamp || '');

    if (!start || job?.metadata?.labels?.[RUN_LABEL] !== this.bundleName) {
      throw new BundleError('request', 'job');
    }
    const elapsed = Math.max(0, Math.ceil((nowMs - start) / 1000));
    const current = (job as { spec?: { activeDeadlineSeconds?: number } }).spec?.activeDeadlineSeconds || 0;

    if (current >= MAX_DEADLINE_SECONDS) {
      return undefined;
    }
    const wanted = Math.min(Math.max(current, elapsed) + EXTEND_SECONDS, MAX_DEADLINE_SECONDS);

    await this.request(path, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body:    { spec: { activeDeadlineSeconds: wanted } }
    });

    return start + wanted * 1000;
  }

  public async getStatus(): Promise<BundleStatus> {
    return await this.rawRequest(`${ this.proxyBase }/status`, { headers: this.accessToken ? { [TOKEN_HEADER]: this.accessToken } : {} }) as BundleStatus;
  }

  /**
   * Explains a manager that does not answer: still starting, unschedulable, on a node that went
   * away, failing to pull its image, rejected by admission, or gone.
   */
  public async diagnose(): Promise<ManagerDiagnosis> {
    const ns = this.namespace;
    const nsObj = await this.request(`/api/v1/namespaces/${ ns }`, { allow: [404] }) as K8sObject | undefined;

    if (!nsObj || isTerminating(nsObj) || nsObj.metadata?.labels?.[RUN_LABEL] !== this.bundleName) {
      return { state: 'gone', code: 'jobGone' };
    }
    const job = await this.request(`/apis/batch/v1/namespaces/${ ns }/jobs/${ this.managerName }`, { allow: [404] }) as JobLike | undefined;

    if (!job || job.metadata?.labels?.[RUN_LABEL] !== this.bundleName || job.metadata?.deletionTimestamp) {
      return { state: 'gone', code: 'jobGone' };
    }
    const failed = job.status?.conditions?.find((c) => c.type === 'Failed' && c.status === 'True');

    // The manager serves the bundle until the deadline and never exits on its own; a Job that
    // completed means its pod was stopped (deleted, drained) and the Job will not retry.
    if (!failed && (isTrue(job.status?.conditions, 'Complete') || (job.status?.succeeded || 0) > 0)) {
      return { state: 'failed', code: 'collectorStopped' };
    }
    // The node agents carry the run label too; only the manager pod has app=support-bundle-manager.
    // With retries there can be several: the newest one counts.
    const pods = (await this.list<PodLike>(`/api/v1/namespaces/${ ns }/pods`, `app=${ APP_LABEL },${ RUN_LABEL }=${ this.bundleName }`) || [])
      .slice()
      .sort((a, b) => (Date.parse(b.metadata?.creationTimestamp || '') || 0) - (Date.parse(a.metadata?.creationTimestamp || '') || 0) ||
        String(b.metadata?.name).localeCompare(String(a.metadata?.name)));
    const pod = pods[0];
    const evicted = pod?.status?.reason === 'Evicted' ? { code: 'evicted' as DiagnosisCode, detail: `${ pod.spec?.nodeName || '?' }: ${ pod.status?.message || '' }`.trim() } : undefined;
    // Pods the Job may still start after this one.
    const retriesLeft = (job.status?.failed || 0) < (job.spec?.backoffLimit ?? 0);

    if (failed) {
      // Say why the last pod went, when it was evicted, rather than "backoff limit reached".
      return evicted ? { state: 'failed', ...evicted } : {
        state: 'failed', code: 'jobFailed', detail: failed.message || failed.reason
      };
    }
    if (evicted) {
      return { state: retriesLeft ? 'starting' : 'failed', ...evicted };
    }

    if (!pod) {
      // Events outlive their Job, so only look at this Job's (by uid), newest first.
      const uid = job.metadata?.uid;
      const field = encodeURIComponent(uid ? `involvedObject.uid=${ uid }` : `involvedObject.name=${ this.managerName }`);
      const events = await this.request(`/api/v1/namespaces/${ ns }/events?fieldSelector=${ field }`, { allow: [404] }) as K8sList<EventLike> | undefined;
      const failedCreate = (events?.items || [])
        .filter((e) => e.reason === 'FailedCreate' && (!uid || !e.involvedObject?.uid || e.involvedObject.uid === uid))
        .sort((a, b) => eventTime(b) - eventTime(a))[0];

      if (failedCreate) {
        // Pod Security admission (e.g. a cluster-wide `restricted` default that ignores namespace
        // labels, or a policy engine) rejected the manager pod.
        const psa = /violates PodSecurity/i.test(failedCreate.message || '');

        return {
          state: 'failed', code: psa ? 'podSecurity' : 'podCreateFailed', detail: failedCreate.message
        };
      }

      return { state: 'starting', code: 'podPending' };
    }

    for (const cs of pod.status?.containerStatuses || []) {
      const waiting = cs.state?.waiting;
      const terminated = cs.state?.terminated;

      if (waiting?.reason && FATAL_WAITING_REASONS.includes(waiting.reason)) {
        const code: DiagnosisCode = waiting.reason.includes('Image') ? 'imagePull' : 'containerFailed';

        return {
          state: 'failed', code, detail: `${ waiting.reason }: ${ waiting.message || '' }`.trim()
        };
      }
      if (terminated) {
        const detail = `${ terminated.reason || '' } ${ terminated.exitCode ?? '' } ${ terminated.message || '' }`.trim();

        // The kit exits non-zero when it is stopped mid-run (a drain, an eviction), and the Job
        // then starts a new manager pod after its backoff. Only the last one is final.
        return retriesLeft ? {
          state: 'starting', code: 'restarting', detail
        } : {
          state: 'failed', code: 'collectorStopped', detail
        };
      }
    }

    const unschedulable = pod.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False');

    if (unschedulable) {
      return {
        state: 'starting', code: 'unschedulable', detail: unschedulable.message
      };
    }

    const nodeName = pod.spec?.nodeName;

    if (nodeName) {
      const node = await this.request(`/api/v1/nodes/${ encodeURIComponent(nodeName) }`, { allow: [404] }) as NodeLike | undefined;

      if (!node || !isTrue(node.status?.conditions, 'Ready')) {
        // The pod is evicted from a lost node after five minutes and the Job starts a new one.
        return {
          state: retriesLeft ? 'starting' : 'failed', code: 'nodeNotReady', detail: nodeName
        };
      }
    }

    return pod.status?.phase === 'Running' ? { state: 'running', code: 'running' } : {
      state: 'starting', code: 'starting', detail: pod.status?.phase
    };
  }

  /**
   * Force-deletes the pods in run namespace `ns` that sit on a node that is not Ready. Such a pod
   * never terminates (agent pods tolerate an unreachable node), and the namespace would stay
   * Terminating for good. Only pods of our own run namespaces are touched.
   */
  private async releaseStuckPods(ns: string): Promise<void> {
    const [nodes, pods] = await Promise.all([
      this.list<NodeLike>('/api/v1/nodes'),
      this.list<K8sObject & { spec?: { nodeName?: string } }>(`/api/v1/namespaces/${ ns }/pods`),
    ]);
    const ready = new Set((nodes || []).filter((n) => isTrue(n.status?.conditions, 'Ready')).map((n) => n.metadata?.name));
    const stuck = (pods || []).filter((p) => !!p.spec?.nodeName && !ready.has(p.spec.nodeName));

    await Promise.all(stuck.map((p) => this.request(`/api/v1/namespaces/${ ns }/pods/${ p.metadata?.name }`, {
      method: 'DELETE',
      body:   {
        kind: 'DeleteOptions', apiVersion: 'v1', gracePeriodSeconds: 0, ...(p.metadata?.uid ? { preconditions: { uid: p.metadata.uid } } : {})
      },
      allow: [404, 409]
    })));
  }

  /**
   * Removes what this extension created. Cluster RBAC goes first and explicitly, so a read-all
   * ClusterRole never depends on the namespace finishing its termination; then the namespaces,
   * then the run pods stuck on nodes that are not Ready (see `releaseStuckPods`).
   * - Default: this run's ClusterRole (which takes its binding) and its namespace (which takes
   *   everything in it). Does not wait for the namespace to finish terminating.
   * - `allRuns`: every run namespace and cluster RBAC object labelled as ours, plus what older
   *   versions left in `cattle-system`: the per-run objects of 0.3 (labelled as ours) and their
   *   agent DaemonSets, and the fixed-name objects of versions before 0.2 when they are
   *   recognisably ours. Stuck pods are released in every swept run namespace, including those
   *   already terminating. Runs that are still alive are kept (see `liveRuns`): those with an
   *   active Job, and anything younger than `START_GRACE_MS`, which may be another dialog's start
   *   in progress. Only `replace` removes them too.
   * Throws `BundleError('cleanup')` listing what could not be removed.
   */
  public async cleanup(opts: { allRuns?: boolean; replace?: boolean; nowMs?: number } = {}): Promise<void> {
    const rbacTasks: Array<{ what: string; run: () => Promise<unknown> }> = [];
    const tasks: Array<{ what: string; run: () => Promise<unknown> }> = [];
    const podTasks: Array<{ what: string; run: () => Promise<unknown> }> = [];

    if (!opts.allRuns && !this.id) {
      // Nothing was created by this client (e.g. the start was refused as busy): touch nothing.
      return;
    }
    if (opts.allRuns) {
      const sel = `${ CREATED_BY_LABEL }=true`;
      // Without `replace`, a sweep must not take a live run (another dialog's) with it.
      const live = opts.replace ? () => false : await this.liveRuns(opts.nowMs ?? Date.now());
      const sweep = (what: string, path: string, filter: (o: K8sObject) => boolean = () => true, into = tasks) => into.push({
        what,
        run: async() => {
          const items = (await this.list(path, sel) || []).filter((o) => filter(o) && !live(o));
          const settled = await Promise.allSettled(items.map((i) => this.del(`${ path }/${ i.metadata?.name }`, i.metadata?.uid)));
          const failed = settled.filter((r) => r.status === 'rejected');

          if (failed.length) {
            throw new Error(`${ failed.length } ${ what }`);
          }
        }
      });
      const old = OLD_LAYOUT_NAMESPACE;

      // Only objects whose names are ours as well as their labels: a label alone can be set by
      // anyone. A namespace that is already terminating needs nothing more.
      const rbacName = (o: K8sObject) => RUN_RBAC_RE.test(o.metadata?.name || '');

      sweep('clusterrolebindings', '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings', rbacName, rbacTasks);
      sweep('clusterroles', '/apis/rbac.authorization.k8s.io/v1/clusterroles', rbacName, rbacTasks);
      tasks.push({
        what: 'namespaces',
        run:  async() => {
          const items = (await this.list('/api/v1/namespaces', sel) || [])
            .filter((n) => !!runIdOfNamespace(n.metadata?.name) && !isTerminating(n) && !live(n));
          const settled = await Promise.allSettled(items.map(async(n) => {
            const name = n.metadata?.name || '';

            try {
              await this.del(`/api/v1/namespaces/${ name }`, n.metadata?.uid);
            } catch (e) {
              // At least stop the collector and remove its token.
              await this.stopRunIn(name).catch(() => undefined);
              throw e;
            }
          }));
          const failed = settled.filter((r) => r.status === 'rejected');

          if (failed.length) {
            throw new Error(`${ failed.length } namespaces`);
          }
        }
      });
      podTasks.push({
        what: 'stuck pods',
        run:  async() => {
          const runs = (await this.list('/api/v1/namespaces', sel) || [])
            .filter((n) => !live(n))
            .map((n) => n.metadata?.name || '')
            .filter((n) => !!runIdOfNamespace(n));

          await Promise.all(runs.map((n) => this.releaseStuckPods(n)));
        }
      });
      // Runs of 0.3, which lived in cattle-system.
      sweep('jobs', `/apis/batch/v1/namespaces/${ old }/jobs`);
      sweep('services', `/api/v1/namespaces/${ old }/services`);
      sweep('rolebindings', `/apis/rbac.authorization.k8s.io/v1/namespaces/${ old }/rolebindings`);
      sweep('roles', `/apis/rbac.authorization.k8s.io/v1/namespaces/${ old }/roles`);
      sweep('serviceaccounts', `/api/v1/namespaces/${ old }/serviceaccounts`);
      tasks.push({
        what: 'daemonsets',
        run:  async() => {
          const items = await this.list(`/apis/apps/v1/namespaces/${ old }/daemonsets`) || [];
          const ours = items.filter((d) => (d.metadata?.name || '').startsWith(`${ AGENT_DS_PREFIX }${ BUNDLE_PREFIX }`))
            .filter((d) => !live({ ...d, metadata: { ...d.metadata, labels: { [RUN_LABEL]: (d.metadata?.name || '').slice(AGENT_DS_PREFIX.length) } } }));

          await Promise.all(ours.map((d) => this.del(`/apis/apps/v1/namespaces/${ old }/daemonsets/${ d.metadata?.name }`)));
        }
      });
      tasks.push({ what: 'pre-0.2 objects', run: () => this.cleanupLegacy() });
    } else {
      rbacTasks.push({ what: 'clusterrole', run: () => this.delOwn(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${ this.rbacName }`, this.roleUid) });
      tasks.push({
        what: 'namespace',
        run:  async() => {
          try {
            await this.delOwn(`/api/v1/namespaces/${ this.namespace }`, this.namespaceUid);
          } catch (e) {
            // The namespace stays (e.g. a webhook blocks the delete): stop the collector and
            // remove the token one by one, so the bundle is not served until the deadline.
            await this.stopRunIn(this.namespace, this.jobUid).catch(() => undefined);
            throw e;
          }
        }
      });
      podTasks.push({ what: 'stuck pods', run: () => this.releaseStuckPods(this.namespace) });
    }

    const failed: string[] = [];

    // In order: cluster RBAC, then namespaces and old-layout objects, then stuck pods. A failed
    // step does not stop the later ones.
    for (const group of [rbacTasks, tasks, podTasks]) {
      const results = await Promise.allSettled(group.map((t) => t.run()));

      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          failed.push(`${ group[i].what }: ${ errorText(r.reason) }`);
        }
      });
    }

    if (failed.length) {
      throw new BundleError('cleanup', failed.join('; '));
    }
  }

  /**
   * Deletes a run's namespaced objects one by one, for when its namespace cannot be deleted: the
   * Job (its pods with it), the token Secret, Service, Role, RoleBinding and ServiceAccount
   * labelled as ours, and the agent DaemonSet. Only in a run namespace.
   */
  private async stopRunIn(ns: string, jobUid?: string): Promise<void> {
    if (!runIdOfNamespace(ns)) {
      return;
    }
    const sel = `${ CREATED_BY_LABEL }=true`;
    const kinds = [
      `/apis/batch/v1/namespaces/${ ns }/jobs`,
      `/api/v1/namespaces/${ ns }/secrets`,
      `/api/v1/namespaces/${ ns }/services`,
      `/apis/rbac.authorization.k8s.io/v1/namespaces/${ ns }/rolebindings`,
      `/apis/rbac.authorization.k8s.io/v1/namespaces/${ ns }/roles`,
      `/api/v1/namespaces/${ ns }/serviceaccounts`,
    ];
    const settled = await Promise.allSettled(kinds.map(async(path) => {
      const items = await this.list(path, sel) || [];

      await Promise.all(items.map((i) => this.del(`${ path }/${ i.metadata?.name }`, (path.endsWith('/jobs') && jobUid) || i.metadata?.uid)));
    }));
    const ds = `/apis/apps/v1/namespaces/${ ns }/daemonsets`;
    const agents = ((await this.list(ds).catch(() => undefined)) || []).filter((d) => (d.metadata?.name || '').startsWith(`${ AGENT_DS_PREFIX }${ BUNDLE_PREFIX }`));

    await Promise.allSettled(agents.map((d) => this.del(`${ ds }/${ d.metadata?.name }`, d.metadata?.uid)));
    const failed = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;

    if (failed) {
      throw failed.reason;
    }
  }

  /**
   * Which objects belong to a run that may still be in use: one whose Job is active (by the run
   * label), or anything created less than `START_GRACE_MS` ago (a start in progress, possibly of
   * another dialog whose busy check ran before this one's objects existed).
   */
  private async liveRuns(nowMs: number): Promise<(o: K8sObject) => boolean> {
    const active = await this.activeRuns();
    const bundles = new Set(active.map((r) => r.bundleName).filter((b) => !!b));

    return (o: K8sObject) => {
      const created = Date.parse(o.metadata?.creationTimestamp || '');
      const young = !Number.isNaN(created) && nowMs - created < START_GRACE_MS;
      const run = o.metadata?.labels?.[RUN_LABEL] || '';

      return young || (!!run && bundles.has(run));
    };
  }

  /** Removes the fixed-name objects of versions before 0.2, but only when they look like ours. */
  private async cleanupLegacy(): Promise<void> {
    const ns = OLD_LAYOUT_NAMESPACE;
    const get = (path: string) => this.request(path, { allow: [403, 404] }) as Promise<(K8sObject & Record<string, unknown>) | undefined>;
    const deployPath = `/apis/apps/v1/namespaces/${ ns }/deployments/${ LEGACY_NAME }`;
    const crbPath = `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${ LEGACY_RBAC_NAME }`;
    const [deploy, crb] = await Promise.all([get(deployPath), get(crbPath)]);
    const deployIsOurs = deploy?.metadata?.labels?.app === APP_LABEL;
    const subjects = (crb?.subjects || []) as Array<{ kind?: string; name?: string; namespace?: string }>;
    const crbIsOurs = (crb?.roleRef as { name?: string } | undefined)?.name === LEGACY_RBAC_NAME &&
      subjects.length === 1 && subjects[0].kind === 'ServiceAccount' && subjects[0].name === LEGACY_RBAC_NAME && subjects[0].namespace === ns;

    if (!deployIsOurs && !crbIsOurs) {
      return;
    }
    const allow = [403, 404];

    await Promise.all([
      deployIsOurs ? this.del(deployPath, deploy?.metadata?.uid, allow) : undefined,
      (async() => {
        const svc = await get(`/api/v1/namespaces/${ ns }/services/${ LEGACY_NAME }`);

        if (svc?.metadata?.labels?.app === APP_LABEL) {
          await this.del(`/api/v1/namespaces/${ ns }/services/${ LEGACY_NAME }`, svc.metadata?.uid, allow);
        }
      })(),
      crbIsOurs ? this.del(crbPath, crb?.metadata?.uid, allow) : undefined,
      crbIsOurs ? this.del(`/api/v1/namespaces/${ ns }/serviceaccounts/${ LEGACY_RBAC_NAME }`, undefined, allow) : undefined,
      crbIsOurs ? this.del(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${ LEGACY_RBAC_NAME }`, undefined, allow) : undefined,
    ]);
  }

  /**
   * Last-chance removal when the page is closed: deletes the run's namespace (which takes every
   * namespaced object with it) and its ClusterRole (which takes the binding). Fire-and-forget; uses
   * `fetch(..., { keepalive: true })` because normal requests are cancelled on unload. Only objects
   * whose uid this client knows, so a name collision never removes something that is not ours.
   */
  public beaconCleanup(): void {
    if (!this.id || typeof fetch !== 'function' || typeof document === 'undefined') {
      return;
    }
    const csrf = (document.cookie.match(/(?:^|;\s*)CSRF=([^;]+)/) || [])[1];
    const send = (path: string, uid: string) => fetch(`${ this.k8sBase }${ path }`, {
      method:      'DELETE',
      keepalive:   true,
      credentials: 'same-origin',
      headers:     {
        'Content-Type': 'application/json', Accept: 'application/json', ...(csrf ? { 'X-Api-Csrf': decodeURIComponent(csrf) } : {})
      },
      body: JSON.stringify({
        kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Background', preconditions: { uid }
      })
    }).catch(() => undefined);

    // The ClusterRole first: it grants read access to the whole cluster and must not depend on
    // the namespace finishing its termination.
    if (this.roleUid) {
      send(`/apis/rbac.authorization.k8s.io/v1/clusterroles/${ this.rbacName }`, this.roleUid);
    }
    if (this.namespaceUid) {
      send(`/api/v1/namespaces/${ this.namespace }`, this.namespaceUid);
    }
  }
}
