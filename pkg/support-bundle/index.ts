import { importTypes } from '@rancher/auto-import';
import { ActionLocation, IPlugin, ActionOpts } from '@shell/core/types';
import { useShell } from '@shell/apis';
import SupportBundleModal from './components/SupportBundleModal.vue';
import { isAdminUser } from '@shell/store/type-map';
import { canManage, clusterFromAction, isHarvester, resolveTargetCluster } from './utils/cluster';

interface VuexStore {
  commit: (mutation: string, payload: unknown) => void;
  getters?: Record<string, unknown>;
}

/** A Rancher administrator: the same test as the dashboard's admin-only pages (Extensions, Global Settings). */
function isAdmin(store: VuexStore | undefined): boolean {
  try {
    return !!store?.getters && isAdminUser(store.getters) === true;
  } catch {
    return false;
  }
}

/** A cluster the action may target: resolvable, and not Harvester (which has its own bundle). */
function offeredFor(cluster: unknown): boolean {
  return !!resolveTargetCluster(cluster) && !isHarvester(cluster);
}

/**
 * Who may collect: Rancher administrators, and the owners of the cluster (Standard Users
 * included). A bundle holds the cluster's data, so cluster members and project members may not.
 * The dialog's check of the cluster's own RBAC stays the real gate.
 */
function mayCollect(store: VuexStore | undefined, cluster: unknown): boolean {
  return isAdmin(store) || canManage(cluster);
}

/** The cluster object an action was invoked on: the table row first, then the header's `opts.cluster`. */
function rawCluster(opts: unknown, resources: unknown): unknown {
  const row = Array.isArray(resources) ? resources[0] : resources;

  return resolveTargetCluster(row) ? row : (opts as { cluster?: unknown } | undefined)?.cluster;
}

export default function(plugin: IPlugin, internal?: { store?: VuexStore }): void {
  importTypes(plugin);

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  plugin.metadata = require('./package.json');

  const actionConfig = {
    labelKey:   'supportBundle.action.label',
    tooltipKey: 'supportBundle.action.tooltip',
    icon:       'icon-download',
    /** Table rows pass the row; a cluster still being provisioned has no management cluster yet. */
    enabled(resource?: unknown): boolean {
      return offeredFor(resource) && mayCollect(internal?.store, resource);
    },
    invoke(this: unknown, opts: ActionOpts, resources: unknown[] | unknown): void {
      const target = clusterFromAction(opts, resources);
      const store = internal?.store ||
        ((this as Record<string, unknown>)?.$store as VuexStore | undefined) ||
        ((opts as unknown as Record<string, unknown>)?.store as VuexStore | undefined);

      if (!mayCollect(store, rawCluster(opts, resources))) {
        // eslint-disable-next-line no-console
        console.error('Support bundle: only Rancher administrators and cluster owners can collect a support bundle');

        return;
      }

      if (!target) {
        // eslint-disable-next-line no-console
        console.error('Support bundle: could not determine the target cluster');

        return;
      }

      if (store && typeof store.commit === 'function') {
        store.commit('modal/openModal', {
          component:           SupportBundleModal,
          componentProps:      { cluster: target },
          resources:           [target],
          modalWidth:          '640px',
          // A stray click must not abandon a running collection; the dialog has explicit buttons.
          closeOnClickOutside: false
        });

        return;
      }

      try {
        useShell().modal.open(SupportBundleModal, {
          resources:           [target],
          props:               { cluster: target },
          closeOnClickOutside: false
        } as Parameters<ReturnType<typeof useShell>['modal']['open']>[1]);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error('Support bundle: failed to open the dialog', err);
      }
    }
  };

  // Cluster Management list and other cluster tables (row ⋮ menu)
  plugin.addAction(
    ActionLocation.TABLE,
    { resource: ['management.cattle.io.cluster', 'provisioning.cattle.io.cluster'] },
    actionConfig
  );

  // Cluster explorer header. Shell calls `enabled(ctx)` with the header component, whose
  // `currentCluster` is the cluster being explored.
  plugin.addAction(
    ActionLocation.HEADER,
    { product: ['explorer'] },
    {
      ...actionConfig,
      // Shell always draws header buttons; a disabled one says why.
      disabledTooltipKey: 'supportBundle.action.disabledTooltip',
      enabled(ctx?: unknown): boolean {
        const header = ctx as { currentCluster?: unknown; $store?: VuexStore } | null | undefined;

        if (ctx === undefined) {
          return isAdmin(internal?.store);
        }

        return offeredFor(header?.currentCluster) && mayCollect(internal?.store || header?.$store, header?.currentCluster);
      }
    }
  );
}
