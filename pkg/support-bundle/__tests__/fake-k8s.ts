/**
 * A small in-memory Kubernetes API that stands in for shell's `<store>/request` action.
 *
 * It mirrors how shell's request action behaves: it resolves with the parsed JSON body and rejects
 * with the Kubernetes `Status` body, which carries the HTTP code on a non-enumerable `_status`.
 *
 * Modelled, because the code under test depends on it (and no more lenient than Kubernetes):
 * - `/k8s/clusters/<id>/api/v1/...` and `/k8s/clusters/<id>/apis/<group>/<version>/...`
 * - POST to a collection (409 when the name exists, 400 when the body names another namespace),
 *   GET item / list (`labelSelector` and `fieldSelector` equality terms), PUT (resourceVersion must
 *   match), PATCH (merge / strategic merge only, 415 otherwise), DELETE (404 when missing, 409 when
 *   `preconditions.uid` or `preconditions.resourceVersion` does not match)
 * - asynchronous garbage collection: an object whose owners are all gone is removed at the start
 *   of the next request (or on `runGc()`). Owners are looked up by uid, a namespaced dependent may
 *   have a cluster-scoped owner or one in its own namespace, and a cluster-scoped dependent with a
 *   namespaced owner kind is unresolvable and never collected (as in Kubernetes >= 1.20)
 * - namespaces: a namespaced object can only be created in a namespace that exists (404) and is not
 *   terminating (403). DELETE of a namespace marks it Terminating (a second DELETE is a 409);
 *   `runNamespaceController()` then removes everything in it and the namespace itself, as the
 *   namespace controller does asynchronously
 * - lists of a namespaced resource across all namespaces (`/apis/batch/v1/jobs`)
 * - `GET /apis` (the API group list, or aggregated discovery when asked for), `GET /apis/<group>/<version>`
 *   (legacy per-group discovery) and SelfSubjectAccessReviews (`access` decides)
 * - an optional Job controller: no pod while `spec.suspend` is true, one pod when a Job is created
 *   unsuspended or unsuspended later. The pod is "scheduled" on the first node (by name) that
 *   matches the pod's nodeSelector and node affinity (`matchFields` on `metadata.name` and
 *   `matchExpressions` on labels) and whose NoSchedule/NoExecute taints the pod tolerates. Node
 *   conditions add their taints as the node lifecycle controller does: NotReady ->
 *   `node.kubernetes.io/not-ready`, cordoned -> `unschedulable`, DiskPressure -> `disk-pressure`,
 *   MemoryPressure, PIDPressure and NetworkUnavailable likewise. No candidate: the pod stays
 *   Pending with `PodScheduled=False`.
 * - route overrides (`on`, `fail`, `forbid`) and requests that never answer (`hang`)
 */

export interface K8sObj {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    ownerReferences?: Array<{ uid?: string; kind?: string; [key: string]: unknown }>;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface RequestPayload {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  data?: unknown;
  redirectUnauthorized?: boolean;
  timeout?: number;
  [key: string]: unknown;
}

export interface RecordedCall {
  action: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  data: unknown;
  redirectUnauthorized: unknown;
  timeout: unknown;
  /** Decoded cluster ID taken from `/k8s/clusters/<id>`. */
  clusterId: string;
  /** Raw cluster segment, as it appeared in the URL. */
  rawClusterId: string;
  /** Path after `/k8s/clusters/<id>`, without the query string, decoded. */
  path: string;
  query: URLSearchParams;
}

export interface Route {
  method: string;
  path: RegExp;
  handler: (call: RecordedCall) => unknown;
  /** When set, the route only answers this many times. */
  times?: number;
}

export interface StatusError {
  kind: 'Status';
  apiVersion: 'v1';
  status: 'Failure';
  message: string;
  reason: string;
  code: number;
  _status?: number;
}

export type ResourceAttributes = Record<string, string | undefined>;

const REASONS: Record<number, string> = {
  400: 'BadRequest',
  403: 'Forbidden',
  404: 'NotFound',
  405: 'MethodNotAllowed',
  409: 'AlreadyExists',
  415: 'UnsupportedMediaType',
  422: 'Invalid',
  500: 'InternalError',
  503: 'ServiceUnavailable',
};

/** Kinds that are cluster-scoped, for owner reference resolution. */
const CLUSTER_SCOPED_KINDS = new Set(['ClusterRole', 'ClusterRoleBinding', 'Node', 'Namespace', 'PersistentVolume', 'CustomResourceDefinition']);

const PATCH_TYPES = ['application/merge-patch+json', 'application/strategic-merge-patch+json'];

/** The object shell's request action rejects with. */
export function k8sError(code: number, message = `HTTP ${ code }`, reason = REASONS[code] || 'Unknown'): StatusError {
  const err: StatusError = {
    kind: 'Status', apiVersion: 'v1', status: 'Failure', message, reason, code
  };

  Object.defineProperty(err, '_status', { value: code, enumerable: false });

  return err;
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** RFC 7386 JSON merge patch. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) {
    return clone(patch);
  }
  const out: Record<string, unknown> = isPlainObject(target) ? { ...target } : {};

  Object.entries(patch).forEach(([k, v]) => {
    if (v === null) {
      delete out[k];
    } else {
      out[k] = mergePatch(out[k], v);
    }
  });

  return out;
}

function getPath(obj: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<unknown>((acc, key) => (isPlainObject(acc) ? acc[key] : undefined), obj);
}

/** Evaluates comma-separated `k=v`, `k==v`, `k!=v` and bare `k` terms. */
export function matchesSelector(values: (key: string) => unknown, selector: string | null): boolean {
  if (!selector) {
    return true;
  }

  return selector.split(',').map((t) => t.trim()).filter((t) => !!t).every((term) => {
    const ne = term.indexOf('!=');

    if (ne >= 0) {
      return values(term.slice(0, ne).trim()) !== term.slice(ne + 2).trim();
    }
    const eq = term.indexOf('=');

    if (eq < 0) {
      return values(term) !== undefined;
    }
    const key = term.slice(0, eq).trim();
    const value = term.slice(term[eq + 1] === '=' ? eq + 2 : eq + 1).trim();

    return values(key) === value;
  });
}

interface ParsedPath {
  /** Collection path, e.g. `/api/v1/namespaces/ns/pods` or `/apis/rbac.authorization.k8s.io/v1/clusterroles`. */
  collection: string;
  name?: string;
  namespace?: string;
  resource: string;
  /** Anything after the name, e.g. `proxy/status` for a service proxy. */
  subresource?: string;
}

export function parseK8sPath(path: string): ParsedPath | undefined {
  const segs = path.split('/').filter((s) => s !== '');
  let prefixLen: number;

  if (segs[0] === 'api' && segs.length >= 2) {
    prefixLen = 2;
  } else if (segs[0] === 'apis' && segs.length >= 3) {
    prefixLen = 3;
  } else {
    return undefined;
  }
  const prefix = `/${ segs.slice(0, prefixLen).join('/') }`;
  const rest = segs.slice(prefixLen);

  if (!rest.length) {
    return undefined;
  }

  if (rest[0] === 'namespaces' && rest.length >= 3) {
    return {
      collection:  `${ prefix }/namespaces/${ rest[1] }/${ rest[2] }`,
      namespace:   rest[1],
      resource:    rest[2],
      name:        rest[3],
      subresource: rest.length > 4 ? rest.slice(4).join('/') : undefined,
    };
  }

  return {
    collection:  `${ prefix }/${ rest[0] }`,
    resource:    rest[0],
    name:        rest[1],
    subresource: rest.length > 2 ? rest.slice(2).join('/') : undefined,
  };
}

export interface FakeK8sOptions {
  /** Run a Job controller that creates one pod per unsuspended Job. */
  jobController?: boolean;
  /** With jobController: images the nodes cannot pull (the pod then waits in ErrImagePull). */
  unpullable?: (image: string) => boolean;
  /** Groups `GET /apis` returns. */
  apiGroups?: string[];
  /**
   * Aggregated discovery (Kubernetes 1.30+): group -> resources with their verbs. Served only when
   * the request asks for `APIGroupDiscoveryList` in its Accept header, as a real apiserver does.
   */
  aggregated?: Record<string, Array<{ resource: string; verbs: string[] }>>;
  /**
   * Legacy discovery: group -> resources, served at `GET /apis/<group>/v1` and listed (with
   * `apiGroups`) by `GET /apis`. Falls back to `aggregated`; groups without data answer 404.
   */
  groupResources?: Record<string, Array<{ resource: string; verbs: string[] }>>;
  /** Answer for a SelfSubjectAccessReview; everything is allowed by default. */
  access?: (attrs: ResourceAttributes) => boolean;
}

export const NODES = '/api/v1/nodes';
export const NAMESPACES = '/api/v1/namespaces';

interface NodeSelectorTerm {
  matchExpressions?: Array<{ key: string; operator: string; values?: string[] }>;
  matchFields?: Array<{ key: string; operator: string; values?: string[] }>;
}

interface PodSpecLike {
  nodeSelector?: Record<string, string>;
  tolerations?: Array<{ operator?: string; key?: string; value?: string; effect?: string }>;
  affinity?: { nodeAffinity?: { requiredDuringSchedulingIgnoredDuringExecution?: { nodeSelectorTerms?: NodeSelectorTerm[] } } };
}

function inOp(op: string, value: string | undefined, values: string[] = []): boolean {
  if (op === 'In') {
    return value !== undefined && values.includes(value);
  }
  if (op === 'NotIn') {
    return value === undefined || !values.includes(value);
  }
  if (op === 'Exists') {
    return value !== undefined;
  }
  if (op === 'DoesNotExist') {
    return value === undefined;
  }

  return false;
}

const CONDITION_TAINTS: Record<string, string> = {
  DiskPressure:       'node.kubernetes.io/disk-pressure',
  MemoryPressure:     'node.kubernetes.io/memory-pressure',
  PIDPressure:        'node.kubernetes.io/pid-pressure',
  NetworkUnavailable: 'node.kubernetes.io/network-unavailable',
};

/** A node's taints, plus those the node lifecycle controller derives from its conditions. */
function effectiveTaints(node: K8sObj): Array<{ key: string; value?: string; effect: string }> {
  const conds = (getPath(node, 'status.conditions') || []) as Array<{ type?: string; status?: string }>;
  const isTrue = (type: string) => conds.some((c) => c.type === type && c.status === 'True');
  const out = [...((getPath(node, 'spec.taints') || []) as Array<{ key: string; value?: string; effect: string }>)];

  if (!isTrue('Ready')) {
    out.push({ key: 'node.kubernetes.io/not-ready', effect: 'NoSchedule' });
  }
  if (getPath(node, 'spec.unschedulable')) {
    out.push({ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule' });
  }
  Object.entries(CONDITION_TAINTS).forEach(([cond, key]) => {
    if (isTrue(cond)) {
      out.push({ key, effect: 'NoSchedule' });
    }
  });

  return out;
}

/** Kubernetes toleration matching. */
function tolerates(t: { operator?: string; key?: string; value?: string; effect?: string }, taint: { key: string; value?: string; effect: string }): boolean {
  if (t.effect && t.effect !== taint.effect) {
    return false;
  }
  if (!t.key) {
    return t.operator === 'Exists';
  }
  if (t.key !== taint.key) {
    return false;
  }

  return t.operator === 'Exists' || (t.value || '') === (taint.value || '');
}

export class FakeK8s {
  public objects = new Map<string, K8sObj>();
  public calls: RecordedCall[] = [];
  public routes: Route[] = [];
  /** Requests that matched `hang()` and will never be answered. */
  public hung: RecordedCall[] = [];
  public options: FakeK8sOptions;
  private hangs: Route[] = [];
  private rv = 100;
  private uidSeq = 0;

  constructor(options: FakeK8sOptions = {}) {
    this.options = options;
    this.dispatch = this.dispatch.bind(this);
  }

  /** Adds a route that answers before the in-memory store. Throw a `k8sError` to fail. */
  public on(method: string, path: RegExp, handler: Route['handler'], times?: number): this {
    this.routes.push({
      method: method.toUpperCase(), path, handler, times
    });

    return this;
  }

  /** Makes matching requests reject with `code`. */
  public fail(method: string, path: RegExp, code: number, message?: string, times?: number): this {
    return this.on(method, path, () => {
      throw k8sError(code, message);
    }, times);
  }

  /** Makes matching requests fail as RBAC would. */
  public forbid(method: string, path: RegExp, times?: number): this {
    return this.on(method, path, (call) => {
      throw k8sError(403, `${ call.path } is forbidden: User "u-test" cannot ${ call.method.toLowerCase() } it`);
    }, times);
  }

  /** Makes matching requests never settle (a broken tunnel). */
  public hang(method: string, path: RegExp, times?: number): this {
    this.hangs.push({
      method: method.toUpperCase(), path, handler: () => undefined, times
    });

    return this;
  }

  /** Stores an object directly. `collection` is e.g. `/api/v1/namespaces/ns/pods`. */
  public seed(collection: string, obj: K8sObj): K8sObj {
    const stored = this.stamp(collection, clone(obj));

    this.objects.set(`${ collection }/${ stored.metadata?.name }`, stored);

    return clone(stored);
  }

  /** Adds a node; Ready, schedulable and Linux unless told otherwise. */
  public addNode(name: string, opts: {
    ready?: boolean; unschedulable?: boolean; os?: string;
    /** Other conditions that are True, e.g. `DiskPressure`. */
    conditions?: string[];
    taints?: Array<{ key: string; value?: string; effect: string }>;
  } = {}): K8sObj {
    return this.seed(NODES, {
      apiVersion: 'v1',
      kind:       'Node',
      metadata:   { name, labels: { 'kubernetes.io/hostname': name, 'kubernetes.io/os': opts.os || 'linux' } },
      spec:       { ...(opts.unschedulable ? { unschedulable: true } : {}), ...(opts.taints ? { taints: opts.taints } : {}) },
      status:     {
        conditions: [
          { type: 'Ready', status: opts.ready === false ? 'Unknown' : 'True' },
          ...(opts.conditions || []).map((type) => ({ type, status: 'True' })),
        ]
      },
    });
  }

  public get(itemPath: string): K8sObj | undefined {
    return clone(this.objects.get(itemPath));
  }

  public has(itemPath: string): boolean {
    return this.objects.has(itemPath);
  }

  public list(collection: string): K8sObj[] {
    return Array.from(this.objects.entries())
      .filter(([key]) => key.slice(0, key.lastIndexOf('/')) === collection)
      .map(([, obj]) => clone(obj));
  }

  public names(collection: string): string[] {
    return this.list(collection).map((o) => o.metadata?.name || '').sort();
  }

  public callsMatching(method: string, path: RegExp | string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method.toUpperCase() && (typeof path === 'string' ? c.path === path : path.test(c.path)));
  }

  /** `METHOD path` for every call, for asserting on order. */
  public get log(): string[] {
    return this.calls.map((c) => `${ c.method } ${ c.path }`);
  }

  public async dispatch(action: string, payload?: unknown): Promise<unknown> {
    const p = (payload || {}) as RequestPayload;
    const call = this.record(action, p);

    // The garbage collector works in the background; it catches up between requests.
    this.runGc();

    const hang = this.takeRoute(this.hangs, call);

    if (hang) {
      this.hung.push(call);

      return new Promise(() => undefined);
    }

    const route = this.takeRoute(this.routes, call);

    if (route) {
      return clone(await route.handler(call));
    }

    if (call.method === 'GET' && call.path === '/apis') {
      const accept = String((call.headers as Record<string, string> | undefined)?.Accept || '');

      if (this.options.aggregated && accept.includes('as=APIGroupDiscoveryList')) {
        return {
          kind:       'APIGroupDiscoveryList',
          apiVersion: 'apidiscovery.k8s.io/v2',
          items:      Object.entries(this.options.aggregated).map(([name, resources]) => ({
            metadata: { name },
            versions: [{ version: 'v1', resources: resources.map((r) => ({ ...r, subresources: [] })) }]
          }))
        };
      }

      const names = Array.from(new Set([...(this.options.apiGroups || []), ...Object.keys(this.legacyResources())]));

      return {
        kind:       'APIGroupList',
        apiVersion: 'v1',
        groups:     names.map((name) => ({
          name, versions: [{ groupVersion: `${ name }/v1`, version: 'v1' }], preferredVersion: { groupVersion: `${ name }/v1`, version: 'v1' }
        }))
      };
    }
    const groupVersion = call.method === 'GET' ? call.path.match(/^\/apis\/([^/]+)\/([^/]+)\/?$/) : null;

    if (groupVersion) {
      const resources = this.legacyResources()[groupVersion[1]];

      if (!resources || groupVersion[2] !== 'v1') {
        throw k8sError(404, `the server could not find the requested resource (GET ${ call.path })`);
      }

      return {
        kind:         'APIResourceList',
        apiVersion:   'v1',
        groupVersion: `${ groupVersion[1] }/v1`,
        resources:    resources.map((r) => ({
          name: r.resource, namespaced: true, kind: r.resource, verbs: r.verbs
        }))
      };
    }
    if (call.method === 'POST' && call.path === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      const body = call.data as { spec?: { resourceAttributes?: ResourceAttributes } };
      const attrs = body?.spec?.resourceAttributes || {};

      return { ...body, status: { allowed: this.options.access ? this.options.access(attrs) : true } };
    }

    const parsed = parseK8sPath(call.path);

    if (!parsed || parsed.subresource) {
      throw k8sError(404, `the server could not find the requested resource (${ call.method } ${ call.path })`);
    }

    switch (call.method) {
    case 'GET':
      return parsed.name ? this.getItem(parsed) : this.getList(parsed, call.query);
    case 'POST':
      if (parsed.name) {
        throw k8sError(405, 'POST to an item is not allowed');
      }

      return this.create(parsed, call.data as K8sObj);
    case 'PUT':
      return this.replace(parsed, call.data as K8sObj);
    case 'PATCH':
      if (!PATCH_TYPES.includes(call.headers['Content-Type'] || '')) {
        throw k8sError(415, `the body of the request was in an unknown format - accepted media types include: ${ PATCH_TYPES.join(', ') }`);
      }

      return this.patch(parsed, call.data);
    case 'DELETE':
      return this.remove(parsed, call.data as { preconditions?: { uid?: string; resourceVersion?: string } } | undefined);
    default:
      throw k8sError(405, `method ${ call.method } not allowed`);
    }
  }

  /** Finishes terminating namespaces: removes everything in them, then the namespace. */
  public runNamespaceController(): void {
    this.list(NAMESPACES)
      .filter((n) => !!n.metadata?.deletionTimestamp)
      .forEach((n) => {
        const name = n.metadata?.name;

        Array.from(this.objects.keys())
          .filter((key) => parseK8sPath(key)?.namespace === name)
          .forEach((key) => this.objects.delete(key));
        this.objects.delete(`${ NAMESPACES }/${ name }`);
      });
    this.runGc();
  }

  private legacyResources(): Record<string, Array<{ resource: string; verbs: string[] }>> {
    return this.options.groupResources || this.options.aggregated || {};
  }

  /** Removes every object whose owners are all gone, repeatedly, like the garbage collector. */
  public runGc(): void {
    for (let changed = true; changed;) {
      changed = false;
      for (const [key, obj] of Array.from(this.objects.entries())) {
        const refs = obj.metadata?.ownerReferences || [];
        const ns = obj.metadata?.namespace;
        // A cluster-scoped dependent cannot have a namespaced owner: unresolvable, never collected.
        const resolvable = refs.filter((r) => !!ns || CLUSTER_SCOPED_KINDS.has(String(r.kind)));

        if (!resolvable.length) {
          continue;
        }
        const alive = resolvable.some((r) => {
          const owner = this.byUid(String(r.uid));

          return !!owner && (!owner.metadata?.namespace || owner.metadata.namespace === ns);
        });

        if (!alive) {
          this.objects.delete(key);
          changed = true;
        }
      }
    }
  }

  private byUid(uid: string): K8sObj | undefined {
    return Array.from(this.objects.values()).find((o) => o.metadata?.uid === uid);
  }

  private takeRoute(routes: Route[], call: RecordedCall): Route | undefined {
    const route = routes.find((r) => r.method === call.method && r.path.test(call.path) && (r.times === undefined || r.times > 0));

    if (route?.times !== undefined) {
      route.times--;
    }

    return route;
  }

  private record(action: string, p: RequestPayload): RecordedCall {
    const url = String(p.url || '');
    const m = url.match(/^\/k8s\/clusters\/([^/?]+)(\/[^?]*)?(?:\?(.*))?$/);

    if (!m) {
      throw new Error(`FakeK8s: unexpected URL ${ url }`);
    }
    const call: RecordedCall = {
      action,
      url,
      method:               (p.method || 'GET').toUpperCase(),
      headers:              p.headers || {},
      data:                 clone(p.data),
      redirectUnauthorized: p.redirectUnauthorized,
      timeout:              p.timeout,
      clusterId:            decodeURIComponent(m[1]),
      rawClusterId:         m[1],
      path:                 (m[2] || '/').split('/').map((s) => decodeURIComponent(s)).join('/'),
      query:                new URLSearchParams(m[3] || ''),
    };

    this.calls.push(call);

    return call;
  }

  private stamp(collection: string, obj: K8sObj, parsed = parseK8sPath(collection)): K8sObj {
    obj.metadata = obj.metadata || {};
    obj.metadata.uid = obj.metadata.uid || `uid-${ ++this.uidSeq }`;
    obj.metadata.resourceVersion = String(++this.rv);
    obj.metadata.creationTimestamp = obj.metadata.creationTimestamp || '2026-01-01T00:00:00Z';
    if (parsed?.namespace) {
      obj.metadata.namespace = parsed.namespace;
    }

    return obj;
  }

  private getItem(parsed: ParsedPath): K8sObj {
    const obj = this.objects.get(`${ parsed.collection }/${ parsed.name }`);

    if (!obj) {
      throw k8sError(404, `${ parsed.resource } "${ parsed.name }" not found`);
    }

    return clone(obj);
  }

  private getList(parsed: ParsedPath, query: URLSearchParams): unknown {
    const labelSelector = query.get('labelSelector');
    const fieldSelector = query.get('fieldSelector');
    let all = this.list(parsed.collection);

    if (!parsed.namespace) {
      // A namespaced resource listed across all namespaces.
      const prefix = parsed.collection.slice(0, parsed.collection.length - parsed.resource.length - 1);

      all = all.concat(Array.from(this.objects.entries())
        .filter(([key]) => {
          const p = parseK8sPath(key);

          return !!p?.namespace && p.collection === `${ prefix }/namespaces/${ p.namespace }/${ parsed.resource }`;
        })
        .map(([, obj]) => clone(obj)));
    }
    const items = all.filter((o) => {
      return matchesSelector((k) => o.metadata?.labels?.[k], labelSelector) &&
        matchesSelector((k) => {
          const v = getPath(o, k);

          return v === undefined ? undefined : String(v);
        }, fieldSelector);
    });

    return {
      kind: 'List', apiVersion: 'v1', metadata: { resourceVersion: String(this.rv) }, items
    };
  }

  private create(parsed: ParsedPath, body: K8sObj): K8sObj {
    const name = body?.metadata?.name;

    if (!name) {
      throw k8sError(422, `${ parsed.resource } is invalid: metadata.name: Required value`);
    }
    const terms = (getPath(body, 'spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms') ||
      getPath(body, 'spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms') || []) as NodeSelectorTerm[];

    // Same rule as the API server's validateNodeFieldSelectorRequirement.
    if (terms.some((t) => (t.matchFields || []).some((f) => (f.operator === 'In' || f.operator === 'NotIn') && (f.values || []).length !== 1))) {
      throw k8sError(422, `${ parsed.resource } "${ name }" is invalid: spec.template.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchFields[0].values: Required value: must be only one value when \`operator\` is 'In' or 'NotIn' for node field selector`);
    }
    if (parsed.namespace && body.metadata?.namespace && body.metadata.namespace !== parsed.namespace) {
      throw k8sError(400, 'the namespace of the provided object does not match the namespace sent on the request');
    }
    if (parsed.namespace) {
      const ns = this.objects.get(`${ NAMESPACES }/${ parsed.namespace }`);

      if (!ns) {
        throw k8sError(404, `namespaces "${ parsed.namespace }" not found`);
      }
      if (ns.metadata?.deletionTimestamp) {
        throw k8sError(403, `${ parsed.resource } "${ name }" is forbidden: unable to create new content in namespace ${ parsed.namespace } because it is being terminated`);
      }
    }
    const key = `${ parsed.collection }/${ name }`;

    if (this.objects.has(key)) {
      throw k8sError(409, `${ parsed.resource } "${ name }" already exists`);
    }
    const created = clone(body);

    // The API server sets the creation time; seeded objects keep a fixed one.
    created.metadata = { ...created.metadata, creationTimestamp: new Date().toISOString() };
    const obj = this.stamp(parsed.collection, created, parsed);

    this.objects.set(key, obj);

    if (this.options.jobController && parsed.resource === 'jobs' && !getPath(obj, 'spec.suspend')) {
      this.startJobPod(parsed, obj);
    }

    return clone(obj);
  }

  private nodeMatches(node: K8sObj, spec: PodSpecLike): boolean {
    const labels = node.metadata?.labels || {};

    if (Object.entries(spec.nodeSelector || {}).some(([k, v]) => labels[k] !== v)) {
      return false;
    }
    const terms = spec.affinity?.nodeAffinity?.requiredDuringSchedulingIgnoredDuringExecution?.nodeSelectorTerms;

    if (terms?.length) {
      const ok = terms.some((t) => (t.matchExpressions || []).every((e) => inOp(e.operator, labels[e.key], e.values)) &&
        (t.matchFields || []).every((f) => f.key === 'metadata.name' && inOp(f.operator, node.metadata?.name, f.values)));

      if (!ok) {
        return false;
      }
    }

    return effectiveTaints(node).every((taint) => taint.effect === 'PreferNoSchedule' || (spec.tolerations || []).some((t) => tolerates(t, taint)));
  }

  private startJobPod(parsed: ParsedPath, job: K8sObj): void {
    const template = getPath(job, 'spec.template') as K8sObj | undefined;
    const spec = (template?.spec || {}) as PodSpecLike;
    const podCollection = `/api/v1/namespaces/${ parsed.namespace }/pods`;
    const name = `${ job.metadata?.name }-${ (++this.uidSeq).toString(36) }`;
    const node = this.list(NODES).sort((a, b) => String(a.metadata?.name).localeCompare(String(b.metadata?.name))).find((n) => this.nodeMatches(n, spec));
    const nodeCount = this.list(NODES).length;

    this.seed(podCollection, {
      apiVersion: 'v1',
      kind:       'Pod',
      metadata:   {
        name,
        labels:          { ...(template?.metadata?.labels || {}), 'job-name': String(job.metadata?.name) },
        ownerReferences: [{
          apiVersion: 'batch/v1', kind: 'Job', name: job.metadata?.name, uid: job.metadata?.uid, controller: true
        }],
      },
      spec:   { ...clone(spec), ...(node ? { nodeName: node.metadata?.name } : {}) },
      status: node ? {
        phase:             this.options.unpullable?.(String((spec as { containers?: Array<{ image?: string }> }).containers?.[0]?.image)) ? 'Pending' : 'Running',
        containerStatuses: [this.options.unpullable?.(String((spec as { containers?: Array<{ image?: string }> }).containers?.[0]?.image)) ? { state: { waiting: { reason: 'ErrImagePull', message: 'not found' } } } : { state: { running: {} } }]
      } : {
        phase:      'Pending',
        conditions: [{
          type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: `0/${ nodeCount } nodes are available`
        }]
      },
    });
  }

  private replace(parsed: ParsedPath, body: K8sObj): K8sObj {
    const key = `${ parsed.collection }/${ parsed.name }`;
    const current = this.objects.get(key);

    if (!current) {
      throw k8sError(404, `${ parsed.resource } "${ parsed.name }" not found`);
    }
    const rv = body?.metadata?.resourceVersion;

    if (!rv) {
      throw k8sError(422, `${ parsed.resource } "${ parsed.name }" is invalid: metadata.resourceVersion: Invalid value: 0x0: must be specified for an update`);
    }
    if (rv !== current.metadata?.resourceVersion) {
      throw k8sError(409, `Operation cannot be fulfilled on ${ parsed.resource } "${ parsed.name }": the object has been modified`, 'Conflict');
    }
    const next = clone(body);

    next.metadata = { ...next.metadata, uid: current.metadata?.uid };
    this.stamp(parsed.collection, next, parsed);
    this.objects.set(key, next);

    return clone(next);
  }

  private patch(parsed: ParsedPath, body: unknown): K8sObj {
    const key = `${ parsed.collection }/${ parsed.name }`;
    const current = this.objects.get(key);

    if (!current) {
      throw k8sError(404, `${ parsed.resource } "${ parsed.name }" not found`);
    }
    const wasSuspended = !!getPath(current, 'spec.suspend');
    const next = mergePatch(current, body) as K8sObj;

    next.metadata = { ...next.metadata, uid: current.metadata?.uid };
    this.stamp(parsed.collection, next, parsed);
    this.objects.set(key, next);

    if (this.options.jobController && parsed.resource === 'jobs' && wasSuspended && !getPath(next, 'spec.suspend')) {
      this.startJobPod(parsed, next);
    }

    return clone(next);
  }

  private remove(parsed: ParsedPath, options?: { preconditions?: { uid?: string; resourceVersion?: string } }): unknown {
    const key = `${ parsed.collection }/${ parsed.name }`;
    const current = this.objects.get(key);

    if (!current) {
      throw k8sError(404, `${ parsed.resource } "${ parsed.name }" not found`);
    }
    const pre = options?.preconditions;

    if ((pre?.uid && pre.uid !== current.metadata?.uid) || (pre?.resourceVersion && pre.resourceVersion !== current.metadata?.resourceVersion)) {
      throw k8sError(409, `Precondition failed for ${ parsed.resource } "${ parsed.name }"`, 'Conflict');
    }
    if (parsed.collection === NAMESPACES) {
      if (current.metadata?.deletionTimestamp) {
        throw k8sError(409, `Operation cannot be fulfilled on namespaces "${ parsed.name }": The system is ensuring all content is removed from this namespace.  Upon completion, this namespace will automatically be purged by the system.`, 'Conflict');
      }
      current.metadata = { ...current.metadata, deletionTimestamp: '2026-01-01T00:00:01Z' };
      current.status = { phase: 'Terminating' };

      return clone(current);
    }
    this.objects.delete(key);

    return {
      kind: 'Status', apiVersion: 'v1', status: 'Success', details: { name: parsed.name, uid: current.metadata?.uid }
    };
  }
}
