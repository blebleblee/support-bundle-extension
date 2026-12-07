import { IPlugin, ActionLocation, ActionOpts } from '@shell/core/types';
import { useShell } from '@shell/apis';
import extension from '../index';
import packageJson from '../package.json';
import SupportBundleModal from '../components/SupportBundleModal.vue';

// Mock useShell since our extension uses it
jest.mock('@shell/apis', () => ({ useShell: jest.fn().mockReturnValue({ modal: { open: jest.fn() } }) }));
// Shell's admin test reads management schemas; here the getters say it directly.
jest.mock('@shell/store/type-map', () => ({ isAdminUser: (getters: Record<string, unknown>) => getters.isAdmin === true }));

/**
 * Stands in for the dashboard's extension manager.
 */
const mockPlugin = (): IPlugin => {
  const mocks: Record<string | symbol, unknown> = {};

  return new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop in target) {
        return target[prop];
      }

      mocks[prop] = mocks[prop] || jest.fn();

      return mocks[prop];
    }
  }) as unknown as IPlugin;
};

describe('extension entry point', () => {
  it('should expose the package.json metadata to the dashboard', () => {
    const plugin = mockPlugin();

    extension(plugin);

    expect(plugin.metadata).toStrictEqual(packageJson);
  });

  it('should register an action for the cluster table and header', () => {
    const plugin = mockPlugin();

    extension(plugin);

    expect(plugin.addAction).toHaveBeenCalledTimes(2);

    // First call: TABLE
    expect(plugin.addAction).toHaveBeenNthCalledWith(
      1,
      ActionLocation.TABLE,
      { resource: ['management.cattle.io.cluster', 'provisioning.cattle.io.cluster'] },
      expect.objectContaining({
        labelKey: 'supportBundle.action.label',
        icon:     'icon-download'
      })
    );

    // Second call: HEADER (scoped to cluster explorer)
    expect(plugin.addAction).toHaveBeenNthCalledWith(
      2,
      ActionLocation.HEADER,
      { product: ['explorer'] },
      expect.objectContaining({
        labelKey: 'supportBundle.action.label',
        icon:     'icon-download'
      })
    );
  });
});

interface ActionConfig {
  enabled: (resource?: unknown) => boolean;
  invoke: (this: unknown, opts: ActionOpts, resources: unknown) => void;
}

interface FakeStore {
  commit: jest.Mock;
  getters?: Record<string, unknown>;
}

const adminStore = (): FakeStore => ({ commit: jest.fn(), getters: { isAdmin: true } });
const userStore = (): FakeStore => ({ commit: jest.fn(), getters: { isAdmin: false } });

const PROV = 'provisioning.cattle.io.cluster';
const mgmtCluster = {
  id: 'c-m-abcd1234', type: 'management.cattle.io.cluster', nameDisplay: 'prod'
};
const provRow = {
  id: 'fleet-default/prod', type: PROV, nameDisplay: 'prod', mgmt: mgmtCluster
};
const pendingRow = {
  id: 'fleet-default/new', type: PROV, metadata: { name: 'new' }
};
const harvesterMgmt = {
  id: 'c-hv123', type: 'management.cattle.io.cluster', nameDisplay: 'hv', metadata: { name: 'c-hv123', labels: { 'provider.cattle.io': 'harvester' } }
};
const harvesterRow = {
  id: 'fleet-default/hv', type: PROV, nameDisplay: 'hv', mgmt: harvesterMgmt
};

/** Registers the extension; the shell's store is an admin's unless the test says otherwise. */
function register(internal: { store?: FakeStore } = { store: adminStore() }): { table: ActionConfig; header: ActionConfig } {
  const plugin = mockPlugin();

  extension(plugin, internal);
  const calls = (plugin.addAction as unknown as jest.Mock).mock.calls;

  return { table: calls[0][2], header: calls[1][2] };
}

function opts(extra: Record<string, unknown> = {}): ActionOpts {
  return {
    event: {}, isAlt: false, ...extra
  } as unknown as ActionOpts;
}

describe('support bundle action', () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  describe('enabled', () => {
    it('is enabled for a header action called with no argument', () => {
      expect(register().header.enabled()).toBe(true);
    });

    it('is enabled for a row with a management cluster', () => {
      const { table } = register();

      expect(table.enabled(provRow)).toBe(true);
      expect(table.enabled(mgmtCluster)).toBe(true);
    });

    it('is disabled for a row that is still being provisioned', () => {
      expect(register().table.enabled(pendingRow)).toBe(false);
    });

    it('is disabled for null, garbage and missing rows', () => {
      const { table } = register();

      expect(table.enabled(null)).toBe(false);
      expect(table.enabled({})).toBe(false);
      expect(table.enabled()).toBe(false);
      expect(table.enabled({ id: 'local', type: 'namespace' })).toBe(false);
    });

    // Shell's Header.vue calls `action.enabled(this.ctx)` with the header component.
    it('is enabled for a header action called with the header component as context', () => {
      const headerCtx = {
        currentCluster: mgmtCluster, currentProduct: { name: 'explorer' }, $store: {}, $route: {}
      };

      expect(register().header.enabled(headerCtx)).toBe(true);
    });

    it('is enabled in the explorer of the local cluster', () => {
      expect(register().header.enabled({ currentCluster: { id: 'local', type: 'management.cattle.io.cluster' } })).toBe(true);
    });

    it('is disabled for a header context without a usable cluster', () => {
      const { header } = register();

      expect(header.enabled({})).toBe(false);
      expect(header.enabled(null)).toBe(false);
      expect(header.enabled({ currentCluster: null })).toBe(false);
      expect(header.enabled({ currentCluster: pendingRow })).toBe(false);
      // The header component itself is not a cluster, even if it happened to have an id.
      expect(header.enabled({ id: 'local', currentCluster: undefined })).toBe(false);
    });

    it('is hidden from users who neither administer Rancher nor own the cluster', () => {
      const { table, header } = register({ store: userStore() });

      expect(table.enabled(provRow)).toBe(false);
      expect(table.enabled(mgmtCluster)).toBe(false);
      expect(header.enabled()).toBe(false);
      expect(header.enabled({ currentCluster: mgmtCluster })).toBe(false);
    });

    // Rancher gives cluster owners `update` on the management cluster; members only `get`.
    it('is offered to a Standard User who owns the cluster', () => {
      const { table, header } = register({ store: userStore() });
      const owned = { ...mgmtCluster, canUpdate: true };
      const ownedRow = { ...provRow, mgmt: owned };

      expect(table.enabled(owned)).toBe(true);
      expect(table.enabled(ownedRow)).toBe(true);
      expect(table.enabled({ ...mgmtCluster, links: { update: 'https://x/v1/management.cattle.io.clusters/c-m-abcd1234' } })).toBe(true);
      expect(header.enabled({ currentCluster: owned })).toBe(true);
      // owning a Harvester cluster does not bring the action back there
      expect(table.enabled({ ...harvesterMgmt, canUpdate: true })).toBe(false);
    });

    it('opens the dialog for a cluster owner who is not an administrator', () => {
      const store = userStore();
      const { table, header } = register({ store });

      table.invoke.call({}, opts(), [{ ...provRow, mgmt: { ...mgmtCluster, canUpdate: true } }]);
      header.invoke.call({}, opts({ cluster: { ...mgmtCluster, canUpdate: true } }), []);

      expect(store.commit).toHaveBeenCalledTimes(2);
    });

    it('is hidden when no store tells who the user is', () => {
      const { table, header } = register({});

      expect(table.enabled(provRow)).toBe(false);
      expect(header.enabled()).toBe(false);
      expect(header.enabled({ currentCluster: mgmtCluster, $store: userStore() })).toBe(false);
      expect(header.enabled({ currentCluster: mgmtCluster, $store: adminStore() })).toBe(true);
    });

    it('is hidden when the admin check throws', () => {
      const { table } = register({ store: { commit: jest.fn(), getters: undefined } });

      expect(table.enabled(provRow)).toBe(false);
    });

    it('is not offered on Harvester clusters, which have their own support bundle', () => {
      const { table, header } = register();

      expect(table.enabled(harvesterRow)).toBe(false);
      expect(table.enabled(harvesterMgmt)).toBe(false);
      expect(table.enabled({ ...mgmtCluster, status: { provider: 'harvester' } })).toBe(false);
      expect(header.enabled({ currentCluster: harvesterMgmt })).toBe(false);
      expect(header).toStrictEqual(expect.objectContaining({ disabledTooltipKey: 'supportBundle.action.disabledTooltip' }));
      // Guest clusters on Harvester are ordinary RKE2 clusters.
      expect(table.enabled({ ...mgmtCluster, metadata: { labels: { 'provider.cattle.io': 'rke2' } } })).toBe(true);
    });

    it('keeps the table and header actions otherwise identical', () => {
      const { table, header } = register();

      expect(header.invoke).toBe(table.invoke);
      expect(header).toStrictEqual(expect.objectContaining({
        labelKey: 'supportBundle.action.label', tooltipKey: 'supportBundle.action.tooltip', icon: 'icon-download'
      }));
    });
  });

  describe('invoke', () => {
    it('opens the dialog for the resolved management cluster of a table row', () => {
      const store = adminStore();
      const { table } = register({ store });

      table.invoke.call({}, opts(), [provRow]);

      expect(store.commit).toHaveBeenCalledTimes(1);
      expect(store.commit).toHaveBeenCalledWith('modal/openModal', expect.objectContaining({
        component:           SupportBundleModal,
        componentProps:      { cluster: { id: 'c-m-abcd1234', name: 'prod' } },
        resources:           [{ id: 'c-m-abcd1234', name: 'prod' }],
        closeOnClickOutside: false
      }));
    });

    it('opens the dialog for opts.cluster from the header', () => {
      const store = adminStore();
      const { header } = register({ store });

      header.invoke.call({}, opts({ cluster: mgmtCluster }), []);

      expect(store.commit).toHaveBeenCalledWith('modal/openModal', expect.objectContaining({ componentProps: { cluster: { id: 'c-m-abcd1234', name: 'prod' } } }));
    });

    it('falls back to this.$store, then opts.store', () => {
      const thisStore = adminStore();
      const optsStore = adminStore();
      const { table } = register({});

      table.invoke.call({ $store: thisStore }, opts(), [provRow]);
      expect(thisStore.commit).toHaveBeenCalledWith('modal/openModal', expect.objectContaining({ closeOnClickOutside: false }));

      table.invoke.call(undefined, opts({ store: optsStore }), [provRow]);
      expect(optsStore.commit).toHaveBeenCalledWith('modal/openModal', expect.objectContaining({ closeOnClickOutside: false }));
    });

    it('refuses to open the dialog for a user who neither administers Rancher nor owns the cluster', () => {
      const store = userStore();
      const open = jest.fn();

      (useShell as jest.Mock).mockReturnValue({ modal: { open } });
      const { table } = register({ store });

      table.invoke.call({ $store: adminStore() }, opts(), [provRow]);

      expect(store.commit).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith('Support bundle: only Rancher administrators and cluster owners can collect a support bundle');
    });

    it('does nothing for a cluster it cannot resolve', () => {
      const store = adminStore();
      const open = jest.fn();

      (useShell as jest.Mock).mockReturnValue({ modal: { open } });
      const { table } = register({ store });

      table.invoke.call({}, opts(), [pendingRow]);
      table.invoke.call({}, opts(), []);

      expect(store.commit).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledTimes(2);
    });

    it('uses useShell().modal.open when the store cannot commit', () => {
      const open = jest.fn();

      (useShell as jest.Mock).mockReturnValue({ modal: { open } });
      const { table } = register({ store: { getters: { isAdmin: true } } as unknown as FakeStore });

      table.invoke.call(undefined, opts(), [provRow]);

      expect(open).toHaveBeenCalledWith(SupportBundleModal, {
        resources:           [{ id: 'c-m-abcd1234', name: 'prod' }],
        props:               { cluster: { id: 'c-m-abcd1234', name: 'prod' } },
        closeOnClickOutside: false
      });
    });

    it('ignores a store without commit and uses useShell', () => {
      const open = jest.fn();

      (useShell as jest.Mock).mockReturnValue({ modal: { open } });
      const { table } = register({});

      table.invoke.call({ $store: { getters: { isAdmin: true } } }, opts(), [provRow]);

      expect(open).toHaveBeenCalledTimes(1);
    });

    it('logs instead of throwing when the shell modal cannot open', () => {
      (useShell as jest.Mock).mockImplementation(() => {
        throw new Error('no shell');
      });
      const { table } = register({ store: { getters: { isAdmin: true } } as unknown as FakeStore });

      expect(() => table.invoke.call(undefined, opts(), [provRow])).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith('Support bundle: failed to open the dialog', expect.any(Error));
    });
  });
});
