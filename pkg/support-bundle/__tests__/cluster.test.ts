import { clusterFromAction, resolveTargetCluster } from '../utils/cluster';

const PROV = 'provisioning.cattle.io.cluster';
const MGMT = 'management.cattle.io.cluster';

const mgmtCluster = {
  id: 'c-m-abcd1234', type: MGMT, nameDisplay: 'prod', metadata: { name: 'c-m-abcd1234' }, spec: { displayName: 'prod' }
};
const localMgmt = {
  id: 'local', type: MGMT, nameDisplay: 'local', metadata: { name: 'local' }
};

describe('resolveTargetCluster', () => {
  describe('provisioning clusters', () => {
    it('uses the linked management cluster', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, nameDisplay: 'foo', metadata: { name: 'foo' }, mgmt: mgmtCluster
      })).toStrictEqual({ id: 'c-m-abcd1234', name: 'foo' });
    });

    it('falls back to status.clusterName', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, metadata: { name: 'foo' }, status: { clusterName: 'c-m-zzzz9999' }
      })).toStrictEqual({ id: 'c-m-zzzz9999', name: 'foo' });
    });

    it('falls back to mgmtClusterId', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, metadata: { name: 'foo' }, mgmtClusterId: 'c-m-yyyy8888'
      })).toStrictEqual({ id: 'c-m-yyyy8888', name: 'foo' });
    });

    it('prefers mgmt over status.clusterName', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, mgmt: mgmtCluster, status: { clusterName: 'c-m-other000' }
      })?.id).toBe('c-m-abcd1234');
    });

    it('returns nothing for a cluster that has no management cluster yet', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, metadata: { name: 'foo' }, mgmt: null
      })).toBeUndefined();
    });

    it('never uses the provisioning ID itself', () => {
      expect(resolveTargetCluster({ id: 'fleet-default/foo', metadata: { name: 'foo' } })).toBeUndefined();
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, status: { clusterName: 'fleet-default/foo' }
      })).toBeUndefined();
    });

    it('treats an ID with a slash as provisioning even without a type', () => {
      expect(resolveTargetCluster({ id: 'fleet-default/foo', status: { clusterName: 'c-m-abcd1234' } })?.id).toBe('c-m-abcd1234');
    });

    it('resolves the local provisioning cluster to local', () => {
      expect(resolveTargetCluster({
        id: 'fleet-local/local', type: PROV, nameDisplay: 'local', mgmt: localMgmt
      })).toStrictEqual({ id: 'local', name: 'local' });
    });

    it('does not take a provisioning cluster without an ID for local', () => {
      expect(resolveTargetCluster({ type: PROV, metadata: { name: 'local' } })).toBeUndefined();
    });

    it('takes the name from the management cluster when it has none of its own', () => {
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type: PROV, mgmt: mgmtCluster
      })).toStrictEqual({ id: 'c-m-abcd1234', name: 'prod' });
    });
  });

  describe('management clusters', () => {
    it('uses the cluster ID', () => {
      expect(resolveTargetCluster(mgmtCluster)).toStrictEqual({ id: 'c-m-abcd1234', name: 'prod' });
      expect(resolveTargetCluster(localMgmt)).toStrictEqual({ id: 'local', name: 'local' });
    });

    it('falls back through spec.displayName, metadata.name and the ID for the name', () => {
      expect(resolveTargetCluster({
        id: 'c-m-1', spec: { displayName: 'shown' }, metadata: { name: 'meta' }
      })?.name).toBe('shown');
      expect(resolveTargetCluster({ id: 'c-m-1', metadata: { name: 'meta' } })?.name).toBe('meta');
      expect(resolveTargetCluster({ id: 'c-m-1' })?.name).toBe('c-m-1');
    });
  });

  describe('garbage', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a string', 'local'],
      ['a number', 42],
      ['a boolean', true],
      ['an empty object', {}],
      ['an empty array', []],
      ['an object with an empty ID', { id: '' }],
      ['a function', () => 'local'],
    ])('returns nothing for %s', (_label, input) => {
      expect(resolveTargetCluster(input)).toBeUndefined();
    });

    it.each([
      'namespace',
      'pod',
      'fleet.cattle.io.cluster',
      'provisioning.cattle.io.clusters',
      'Management.cattle.io.cluster',
    ])('does not take a resource of type %s for a cluster', (type) => {
      expect(resolveTargetCluster({ id: 'local', type })).toBeUndefined();
      expect(resolveTargetCluster({
        id: 'fleet-default/foo', type, mgmt: mgmtCluster
      })).toBeUndefined();
    });

    it('accepts the two cluster types and untyped objects', () => {
      expect(resolveTargetCluster({ id: 'local', type: MGMT })?.id).toBe('local');
      expect(resolveTargetCluster({
        id: 'fleet-local/local', type: PROV, mgmt: localMgmt
      })?.id).toBe('local');
      expect(resolveTargetCluster({ id: 'local' })?.id).toBe('local');
      expect(resolveTargetCluster({ id: 'local', type: '' })?.id).toBe('local');
    });
  });
});

describe('clusterFromAction', () => {
  const prodRow = {
    id: 'fleet-default/prod', type: PROV, nameDisplay: 'prod', mgmt: mgmtCluster
  };

  it('uses the first table row', () => {
    expect(clusterFromAction({ event: {} }, [prodRow, localMgmt])).toStrictEqual({ id: 'c-m-abcd1234', name: 'prod' });
  });

  it('accepts a single resource instead of an array', () => {
    expect(clusterFromAction({}, mgmtCluster)?.id).toBe('c-m-abcd1234');
  });

  it('prefers the row over the header cluster', () => {
    expect(clusterFromAction({ cluster: localMgmt }, [prodRow])?.id).toBe('c-m-abcd1234');
  });

  it('uses opts.cluster from a header action with no rows', () => {
    expect(clusterFromAction({ cluster: mgmtCluster }, [])).toStrictEqual({ id: 'c-m-abcd1234', name: 'prod' });
    expect(clusterFromAction({ cluster: mgmtCluster }, undefined)?.id).toBe('c-m-abcd1234');
  });

  it('resolves local only when the input is local', () => {
    expect(clusterFromAction({ cluster: localMgmt }, [])?.id).toBe('local');
    expect(clusterFromAction({}, [{
      id: 'fleet-local/local', type: PROV, mgmt: localMgmt
    }])?.id).toBe('local');
  });

  it('returns nothing when nothing resolves', () => {
    expect(clusterFromAction(undefined, undefined)).toBeUndefined();
    expect(clusterFromAction(null, [])).toBeUndefined();
    expect(clusterFromAction({}, [])).toBeUndefined();
    expect(clusterFromAction({ cluster: null }, [{}])).toBeUndefined();
    expect(clusterFromAction({ cluster: 'local' }, ['local'])).toBeUndefined();
  });

  it('never falls back to local for a row that has no management cluster yet', () => {
    const pending = {
      id: 'fleet-default/new', type: PROV, metadata: { name: 'new' }
    };

    expect(clusterFromAction({}, [pending])).toBeUndefined();
    expect(clusterFromAction({ event: {}, isAlt: false }, [pending])?.id).not.toBe('local');
  });
});
