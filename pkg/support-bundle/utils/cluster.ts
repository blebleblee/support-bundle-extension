/** What the dialog needs to know about the cluster a bundle is collected from. */
export interface TargetCluster {
  /** Management cluster ID used in `/k8s/clusters/<id>` (e.g. `local`, `c-m-abcd1234`). */
  id: string;
  name: string;
}

interface ClusterLike {
  id?: string;
  type?: string;
  nameDisplay?: string;
  metadata?: { name?: string; labels?: Record<string, string> };
  spec?: { displayName?: string };
  status?: { clusterName?: string; provider?: string };
  mgmt?: ClusterLike | null;
  mgmtClusterId?: string;
  canUpdate?: boolean;
  links?: Record<string, string>;
}

const PROVISIONING = 'provisioning.cattle.io.cluster';
const MANAGEMENT = 'management.cattle.io.cluster';

/**
 * Resolves a management cluster from what the dashboard hands an action: a
 * `management.cattle.io.cluster` (header action, `opts.cluster`), or a row of the Cluster
 * Management table, which is a `provisioning.cattle.io.cluster` whose own `id` is
 * `fleet-default/<name>` and must not be used in a `/k8s/clusters/` URL.
 *
 * Returns `undefined` rather than guessing, so the action is never pointed at the wrong cluster.
 */
export function resolveTargetCluster(input: unknown): TargetCluster | undefined {
  const c = input as ClusterLike | null | undefined;

  if (!c || typeof c !== 'object') {
    return undefined;
  }

  // Shell hands actions all sorts of objects; only accept the two cluster types (or untyped plain objects).
  if (c.type && c.type !== PROVISIONING && c.type !== MANAGEMENT) {
    return undefined;
  }

  const isProvisioning = c.type === PROVISIONING || (!!c.id && c.id.includes('/'));
  let id: string | undefined;

  if (isProvisioning) {
    id = c.mgmt?.id || c.status?.clusterName || c.mgmtClusterId;
  } else {
    id = c.id;
  }

  if (!id || id.includes('/')) {
    return undefined;
  }

  const name = c.nameDisplay || c.spec?.displayName || c.mgmt?.nameDisplay || c.metadata?.name || id;

  return { id, name };
}

/** First cluster found in an action's arguments: table rows first, then the header's `opts.cluster`. */
export function clusterFromAction(opts: unknown, resources: unknown): TargetCluster | undefined {
  const fromRows = Array.isArray(resources) ? resources[0] : resources;

  return resolveTargetCluster(fromRows) || resolveTargetCluster((opts as { cluster?: unknown } | undefined)?.cluster);
}

/**
 * Whether the cluster is a Harvester cluster (directly, or through a provisioning row's
 * management cluster). Harvester has its own support bundle, so the action is not offered there.
 * Same test as shell's `isHarvesterCluster`: the `provider.cattle.io` label, else `status.provider`.
 */
export function isHarvester(input: unknown): boolean {
  const c = input as ClusterLike | null | undefined;

  if (!c || typeof c !== 'object') {
    return false;
  }
  const mgmt = c.type === PROVISIONING || (!!c.id && c.id.includes('/')) ? c.mgmt : c;
  const provider = mgmt?.metadata?.labels?.['provider.cattle.io'] || mgmt?.status?.provider;

  return provider === 'harvester';
}

/**
 * Whether the user may manage the cluster: Rancher gives cluster owners (and admins) `update` on
 * the management cluster, cluster members only `get`. Reads the dashboard model's `canUpdate`
 * (its `update` link), for a provisioning row through its management cluster.
 */
export function canManage(input: unknown): boolean {
  const c = input as ClusterLike | null | undefined;

  if (!c || typeof c !== 'object') {
    return false;
  }
  const mgmt = c.type === PROVISIONING || (!!c.id && c.id.includes('/')) ? c.mgmt : c;

  return mgmt?.canUpdate === true || !!mgmt?.links?.update;
}
