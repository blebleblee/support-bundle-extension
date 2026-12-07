import { CollectionRunner, RunSnapshot, RunnerOptions } from '../utils/collection-runner';
import { BundleError } from '../utils/bundle-manager';
import type { BundleStatus, ManagerDiagnosis } from '../utils/bundle-manager';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let res!: (v: T) => void;
  let rej!: (e: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    res = resolve;
    rej = reject;
  });

  return {
    promise, resolve: res, reject: rej
  };
}

/** Lets every pending promise continuation run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await Promise.resolve();
  }
}

const POLL_MS = 1000;
const GRACE_MS = 5000;
const REQUEST_MS = 4000;
const MAX_WAIT_MS = 60000;
const NOT_ANSWERING_MS = 30000;
const START_TIME = 1000000;

function status(patch: Partial<BundleStatus> = {}): BundleStatus {
  return {
    Progress: 0, Phase: 'init', Error: false, ...patch
  };
}

interface PendingTimer {
  fn: () => void;
  ms: number;
  due: number;
}

function setup(opts: RunnerOptions = {}) {
  let time = START_TIME;
  let nextId = 1;
  const timers = new Map<number, PendingTimer>();

  const schedule = jest.fn((fn: () => void, ms: number) => {
    const id = nextId++;

    timers.set(id, {
      fn, ms, due: time + ms
    });

    return id;
  });
  const cancel = jest.fn((h: unknown) => {
    timers.delete(h as number);
  });

  const client = {
    startCollection: jest.fn((_opts?: unknown): Promise<string> => Promise.resolve('bundle')),
    getStatus:       jest.fn((): Promise<BundleStatus> => Promise.resolve(status())),
    diagnose:        jest.fn((): Promise<ManagerDiagnosis> => Promise.resolve({
      state: 'starting', code: 'podPending', detail: 'Pending'
    })),
    cleanup:    jest.fn((_opts?: unknown): Promise<void> => Promise.resolve()),
    bundleName: 'rancher-bundle-mine',
  };

  const updates: RunSnapshot[] = [];
  const runner = new CollectionRunner(client, (s) => updates.push({ ...s }), {
    pollMs:             POLL_MS,
    unreachableGraceMs: GRACE_MS,
    maxWaitMs:          MAX_WAIT_MS,
    requestTimeoutMs:   REQUEST_MS,
    notAnsweringMs:     NOT_ANSWERING_MS,
    now:                () => time,
    schedule,
    cancel,
    ...opts,
  });

  /** Moves fake time forward, firing due timers in order and letting each settle. */
  async function advance(ms: number): Promise<void> {
    const target = time + ms;

    for (;;) {
      const due = Array.from(timers.entries())
        .filter(([, t]) => t.due <= target)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];

      if (!due) {
        break;
      }
      timers.delete(due[0]);
      time = due[1].due;
      due[1].fn();
      await flush();
    }
    time = target;
    await flush();
  }

  /** Pending timers of one kind (poll, deadline or request timeout), told apart by delay. */
  const pending = (ms: number) => Array.from(timers.values()).filter((t) => t.ms === ms).length;

  return {
    runner,
    client,
    updates,
    timers,
    schedule,
    cancel,
    advance,
    polls:     () => pending(POLL_MS),
    deadlines: () => pending(MAX_WAIT_MS),
    last:      () => updates[updates.length - 1],
  };
}

describe('collectionRunner', () => {
  it('goes starting -> collecting -> progress -> ready', async() => {
    const t = setup();

    expect(t.runner.active).toBe(false);
    expect(await t.runner.start({ debug: true })).toBe(true);
    expect(t.client.startCollection).toHaveBeenCalledWith({ debug: true });
    expect(t.updates[0]).toStrictEqual({ state: 'starting', progress: 0 });
    expect(t.last()).toStrictEqual({
      state: 'collecting', progress: 0, deadlineAt: START_TIME + MAX_WAIT_MS
    });
    expect(t.runner.active).toBe(true);
    expect(t.polls()).toBe(1);
    expect(t.deadlines()).toBe(1);

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 30, Phase: 'cluster bundle' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({
      state: 'collecting', progress: 30, phase: 'cluster bundle'
    });

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 70, Phase: '' }));
    await t.advance(POLL_MS);
    // An empty phase keeps the previous one.
    expect(t.last()).toMatchObject({ progress: 70, phase: 'cluster bundle' });

    t.client.getStatus.mockResolvedValueOnce(status({
      Progress: 100, Phase: 'done', FileName: 'b.zip', FileSize: 1234
    }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({
      state: 'ready', progress: 100, fileName: 'b.zip', fileSize: 1234
    });
    expect(t.runner.active).toBe(false);
    // Poll, deadline and request-timeout timers are all gone; only the slow ready-watch remains.
    expect(Array.from(t.timers.values()).map((x) => x.ms)).toStrictEqual([30000]);
    t.runner.stop();
    expect(t.timers.size).toBe(0);
  });

  it('notices a finished bundle that disappears before it is downloaded', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 100, FileName: 'b.zip' }));
    await t.advance(POLL_MS);
    expect(t.last().state).toBe('ready');
    t.client.diagnose.mockResolvedValueOnce({ state: 'running', code: 'running' });
    await t.advance(30000);
    expect(t.last().state).toBe('ready');
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);
    t.client.diagnose.mockResolvedValueOnce({ state: 'gone', code: 'jobGone' });
    await t.advance(30000);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'jobGone' });
    expect(t.timers.size).toBe(0);
  });

  it('is not ready at 100% without a file name', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 100, Phase: 'package' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({ state: 'collecting', progress: 100 });
    expect(t.polls()).toBe(1);

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 90, FileName: 'x.zip' }));
    await t.advance(POLL_MS);
    expect(t.last().state).toBe('collecting');

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 100, FileName: 'x.zip' }));
    await t.advance(POLL_MS);
    expect(t.last().state).toBe('ready');
  });

  it('fails with the collector message when status reports an error', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Error: true, ErrorMessage: 'disk full' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: 'collector', error: 'disk full'
    });
    expect(t.timers.size).toBe(0);
    expect(t.runner.active).toBe(false);
  });

  it('reports a collector error without a message as code only', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Error: true }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'collector' });
    expect(t.last().error).toBeUndefined();
  });

  it('fails with a generic start error without polling when startCollection rejects', async() => {
    const t = setup();

    t.client.startCollection.mockRejectedValueOnce(new Error('boom'));
    expect(await t.runner.start({})).toBe(false);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: 'start', error: 'boom'
    });
    expect(t.schedule).not.toHaveBeenCalled();
    expect(t.runner.active).toBe(false);
  });

  it.each([
    ['busy', 'busy'],
    ['invalidNamespace', 'invalidNamespace'],
    ['forbidden', 'forbidden'],
    ['webhook', 'webhook'],
    ['psaDenied', 'psaDenied'],
    ['noNode', 'noNode'],
    ['request', 'start'],
    ['cleanup', 'start'],
  ] as const)('maps a %s start error to %s', async(code, errorCode) => {
    const t = setup();

    t.client.startCollection.mockRejectedValueOnce(new BundleError(code, 'the detail'));
    expect(await t.runner.start({})).toBe(false);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode, error: 'the detail'
    });
  });

  it('leaves the error text out when the start error has none', async() => {
    const t = setup();

    t.client.startCollection.mockRejectedValueOnce(new BundleError('busy'));
    await t.runner.start({});
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'busy' });
    expect(t.last().error).toBeUndefined();
  });

  it('does not diagnose while the manager is unreachable within the grace period', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    // POLL_MS * 4 < GRACE_MS
    await t.advance(POLL_MS * 4);
    expect(t.client.getStatus).toHaveBeenCalledTimes(4);
    expect(t.client.diagnose).not.toHaveBeenCalled();
    expect(t.last().state).toBe('collecting');
    expect(t.polls()).toBe(1);
  });

  it('diagnoses after the grace period: starting sets waiting and keeps polling', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    await t.advance(GRACE_MS);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
    expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'podPending', detail: 'Pending' } });
    expect(t.polls()).toBe(1);

    // An answer from the manager clears the waiting reason.
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 10 }));
    await t.advance(POLL_MS);
    expect(t.last().waiting).toBeUndefined();
    expect(t.last().progress).toBe(10);
  });

  it('restarts the grace period after the manager answered', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValue(status({ Progress: 5 }));
    await t.advance(GRACE_MS * 2);
    t.client.getStatus.mockRejectedValue(new Error('503'));
    await t.advance(POLL_MS);
    expect(t.client.diagnose).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', 'containerFailed'],
    ['failed', 'jobFailed'],
    ['failed', 'collectorStopped'],
    ['failed', 'nodeNotReady'],
    ['gone', 'jobGone'],
  ] as const)('diagnosis %s/%s fails the run at once with its code and detail', async(state, code) => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValueOnce({
      state, code, detail: `detail-${ code }`
    });
    await t.advance(GRACE_MS);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: code, error: `detail-${ code }`
    });
    expect(t.last().waiting).toBeUndefined();
    expect(t.timers.size).toBe(0);
  });

  it('a diagnosis without detail fails with the code only', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValueOnce({ state: 'gone', code: 'jobGone' });
    await t.advance(GRACE_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'jobGone' });
    expect(t.last().error).toBeUndefined();
  });

  it('keeps polling when diagnose throws', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockRejectedValue(new Error('403'));
    await t.advance(GRACE_MS + POLL_MS);
    expect(t.client.diagnose).toHaveBeenCalledTimes(2);
    expect(t.last().state).toBe('collecting');
    expect(t.polls()).toBe(1);
  });

  it('sends no new request while a diagnose the proxy never answered is still open', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockReturnValueOnce(new Promise<ManagerDiagnosis>(() => undefined));
    await t.advance(GRACE_MS);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
    const statusCalls = t.client.getStatus.mock.calls.length;

    await t.advance(REQUEST_MS + POLL_MS * 5);
    expect(t.client.getStatus.mock.calls.length).toBe(statusCalls);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
    expect(t.last().state).toBe('collecting');

    await t.advance(MAX_WAIT_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'timeout' });
  });

  // Bug: withTimeout() overwrites `outstanding` with the diagnose request; when that settles it
  // clears the guard although the status request is still open, so a hung status request is
  // followed by a new one every requestTimeoutMs + pollMs (collection-runner.ts:137 / :247).
  it('sends no new status request while one the proxy never answered is still open, even after a diagnosis', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockReturnValue(new Promise<BundleStatus>(() => undefined));
    await t.advance(GRACE_MS + REQUEST_MS + POLL_MS * 10);
    expect(t.client.diagnose).toHaveBeenCalled();
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);
  });

  it('resumes polling once a hung request finally settles', async() => {
    const t = setup();
    let settle: (d: ManagerDiagnosis) => void = () => undefined;

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockReturnValueOnce(new Promise<ManagerDiagnosis>((resolve) => {
      settle = resolve;
    }));
    await t.advance(GRACE_MS + REQUEST_MS);
    const statusCalls = t.client.getStatus.mock.calls.length;

    settle({ state: 'starting', code: 'podPending' });
    t.client.getStatus.mockResolvedValue(status({ Progress: 40 }));
    await t.advance(POLL_MS * 2);
    expect(t.client.getStatus.mock.calls.length).toBeGreaterThan(statusCalls);
    expect(t.last().progress).toBe(40);
  });

  it('cancels pending request timers on stop', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockReturnValue(new Promise<BundleStatus>(() => undefined));
    await t.advance(POLL_MS);
    t.runner.stop();
    await t.advance(MAX_WAIT_MS * 2);
    expect(t.last().state).toBe('collecting');
  });

  it('ignores tick() on a runner that was never started', async() => {
    const t = setup();

    await t.runner.tick();
    expect(t.client.getStatus).not.toHaveBeenCalled();
    expect(t.runner.snapshot.state).toBe('idle');
  });

  it('treats a non-status answer as no answer', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValue({ html: '<html>502</html>' } as unknown as BundleStatus);
    await t.advance(GRACE_MS);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
  });

  it('fails with timeout at the deadline while polls keep answering', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValue(status({ Progress: 50 }));
    await t.advance(MAX_WAIT_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'timeout' });
    expect(t.timers.size).toBe(0);
    const polls = t.client.getStatus.mock.calls.length;

    await t.advance(POLL_MS * 5);
    expect(t.client.getStatus).toHaveBeenCalledTimes(polls);
  });

  it('times out even when a status request never settles', async() => {
    // Request timeout longer than the deadline: only the deadline timer can end the run.
    const t = setup({ requestTimeoutMs: MAX_WAIT_MS * 10 });

    await t.runner.start({});
    t.client.getStatus.mockReturnValueOnce(new Promise<BundleStatus>(() => undefined));
    await t.advance(MAX_WAIT_MS);
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'timeout' });
  });

  it('stops waiting for a status request after requestTimeoutMs, but sends no new one until it settles', async() => {
    const t = setup();
    let rejectHung: (e: Error) => void = () => undefined;

    await t.runner.start({});
    t.client.getStatus.mockReturnValueOnce(new Promise<BundleStatus>((_resolve, reject) => {
      rejectHung = reject;
    }));
    await t.advance(POLL_MS);
    expect(t.polls()).toBe(0);
    await t.advance(REQUEST_MS);
    expect(t.polls()).toBe(1);
    await t.advance(POLL_MS * 3);
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);

    // The store's own request timeout ends the hung request; polling resumes.
    rejectHung(new Error('timeout of 30000ms exceeded'));
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 12 }));
    await t.advance(POLL_MS);
    await t.advance(POLL_MS);
    expect(t.client.getStatus).toHaveBeenCalledTimes(2);
    expect(t.last().progress).toBe(12);
  });

  it('never runs two polls at once', async() => {
    const t = setup();
    const slow = deferred<BundleStatus>();

    await t.runner.start({});
    t.client.getStatus.mockReturnValueOnce(slow.promise);
    await t.advance(POLL_MS);
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);
    // Nothing is scheduled while the poll is in flight.
    expect(t.polls()).toBe(0);
    await t.advance(REQUEST_MS - 1);
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);

    slow.resolve(status({ Progress: 20 }));
    await t.advance(0);
    expect(t.polls()).toBe(1);
    expect(t.last().progress).toBe(20);
    await t.advance(POLL_MS);
    expect(t.client.getStatus).toHaveBeenCalledTimes(2);
  });

  it('stop() during an in-flight poll prevents further updates and schedules', async() => {
    const t = setup();
    const slow = deferred<BundleStatus>();

    await t.runner.start({});
    t.client.getStatus.mockReturnValueOnce(slow.promise);
    await t.advance(POLL_MS);
    const count = t.updates.length;
    const scheduled = t.schedule.mock.calls.length;

    t.runner.stop();
    expect(t.deadlines()).toBe(0);
    slow.resolve(status({ Progress: 100, FileName: 'x.zip' }));
    await t.advance(MAX_WAIT_MS * 2);
    expect(t.updates).toHaveLength(count);
    expect(t.schedule.mock.calls).toHaveLength(scheduled);
    expect(t.timers.size).toBe(0);
  });

  it('stop() cancels the scheduled poll and the deadline', async() => {
    const t = setup();

    await t.runner.start({});
    expect(t.timers.size).toBe(2);
    t.runner.stop();
    expect(t.cancel).toHaveBeenCalledTimes(2);
    expect(t.timers.size).toBe(0);
    expect(t.runner.active).toBe(false);
  });

  it('stop() while startCollection is pending prevents polling', async() => {
    const t = setup();
    const pending = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(pending.promise);
    const started = t.runner.start({});

    t.runner.stop();
    pending.resolve('bundle');
    expect(await started).toBe(false);
    expect(t.schedule).not.toHaveBeenCalled();
    expect(t.updates.map((u) => u.state)).toStrictEqual(['starting']);
  });

  it('a start that fails after stop() does not publish an error', async() => {
    const t = setup();
    const pending = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(pending.promise);
    const started = t.runner.start({});

    t.runner.stop();
    pending.reject(new Error('late'));
    expect(await started).toBe(false);
    expect(t.updates.map((u) => u.state)).toStrictEqual(['starting']);
  });

  it('a stale generation passed to tick() does nothing', async() => {
    const t = setup();

    await t.runner.start({});
    await t.runner.tick(-1);
    expect(t.client.getStatus).not.toHaveBeenCalled();
  });

  it('abort() stops polling and cleans up', async() => {
    const t = setup();

    await t.runner.start({});
    await t.runner.abort();
    expect(t.client.cleanup).toHaveBeenCalledTimes(1);
    expect(t.timers.size).toBe(0);
    expect(t.runner.active).toBe(false);
  });

  it('abort() during startCollection cleans up only after start has settled', async() => {
    const t = setup();
    const pending = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(pending.promise);
    const started = t.runner.start({});
    const aborted = t.runner.abort();

    await flush();
    expect(t.client.cleanup).not.toHaveBeenCalled();
    pending.resolve('bundle');
    expect(await started).toBe(false);
    await aborted;
    expect(t.client.cleanup).toHaveBeenCalledTimes(1);
    expect(t.schedule).not.toHaveBeenCalled();
  });

  it('abort() still cleans up when the pending start fails', async() => {
    const t = setup();
    const pending = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(pending.promise);
    const started = t.runner.start({});
    const aborted = t.runner.abort();

    pending.reject(new Error('half deployed'));
    expect(await started).toBe(false);
    await aborted;
    expect(t.client.cleanup).toHaveBeenCalledTimes(1);
    // The aborted run does not turn into an error afterwards.
    expect(t.updates.map((u) => u.state)).toStrictEqual(['starting']);
  });

  it('abort() propagates a cleanup failure', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.cleanup.mockRejectedValueOnce(new BundleError('cleanup', 'job: forbidden'));
    await expect(t.runner.abort()).rejects.toMatchObject({ code: 'cleanup', detail: 'job: forbidden' });
  });

  it('clamps progress to 0..100', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: -5 }));
    await t.advance(POLL_MS);
    expect(t.last().progress).toBe(0);

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 250 }));
    await t.advance(POLL_MS);
    expect(t.last().progress).toBe(100);
    // 250 without a file name is not ready
    expect(t.last().state).toBe('collecting');

    t.client.getStatus.mockResolvedValueOnce(status({ Progress: NaN }));
    await t.advance(POLL_MS);
    expect(t.last().progress).toBe(0);
  });

  it('a restart after an error resets the snapshot', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 40, Phase: 'node bundle' }));
    await t.advance(POLL_MS);
    t.client.getStatus.mockResolvedValueOnce(status({ Error: true, ErrorMessage: 'boom' }));
    await t.advance(POLL_MS);
    expect(t.runner.snapshot.state).toBe('error');

    t.updates.length = 0;
    expect(await t.runner.start({})).toBe(true);
    expect(t.updates[0]).toStrictEqual({ state: 'starting', progress: 0 });
    expect(t.runner.snapshot).toStrictEqual({
      state: 'collecting', progress: 0, deadlineAt: expect.any(Number)
    });
    expect(t.polls()).toBe(1);
    expect(t.deadlines()).toBe(1);
  });

  it('a restart after a timeout measures the deadline from the new start', async() => {
    const t = setup();

    await t.runner.start({});
    await t.advance(MAX_WAIT_MS);
    expect(t.runner.snapshot.errorCode).toBe('timeout');

    await t.runner.start({});
    t.client.getStatus.mockResolvedValue(status({ Progress: 1 }));
    await t.advance(MAX_WAIT_MS - 1);
    expect(t.runner.snapshot.state).toBe('collecting');
    await t.advance(1);
    expect(t.runner.snapshot.errorCode).toBe('timeout');
  });

  it('a restart while a poll is in flight ignores the old poll and keeps one poll chain', async() => {
    const t = setup();
    const slow = deferred<BundleStatus>();

    await t.runner.start({});
    t.client.getStatus.mockReturnValueOnce(slow.promise);
    await t.advance(POLL_MS);
    t.runner.stop();
    await t.runner.start({});
    expect(t.polls()).toBe(1);
    expect(t.deadlines()).toBe(1);

    slow.resolve(status({ Progress: 100, FileName: 'stale.zip' }));
    await flush();
    expect(t.runner.snapshot.state).toBe('collecting');
    expect(t.runner.snapshot.fileName).toBeUndefined();
    expect(t.polls()).toBe(1);
  });

  it('a superseded start() does not start a second poll chain', async() => {
    const t = setup();
    const first = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(first.promise);
    const firstStart = t.runner.start({});

    await t.runner.start({});
    expect(t.polls()).toBe(1);
    first.resolve('old');
    expect(await firstStart).toBe(false);
    expect(t.polls()).toBe(1);
    expect(t.deadlines()).toBe(1);
    expect(t.runner.snapshot.state).toBe('collecting');
  });

  it('a superseded start() that fails does not fail the newer run', async() => {
    const t = setup();
    const first = deferred<string>();

    t.client.startCollection.mockReturnValueOnce(first.promise);
    const firstStart = t.runner.start({});

    await t.runner.start({});
    first.reject(new Error('old run failed'));
    expect(await firstStart).toBe(false);
    expect(t.runner.snapshot.state).toBe('collecting');
    expect(t.runner.snapshot.errorCode).toBeUndefined();
  });

  describe('answers of another run', () => {
    it('a status of another run counts as no answer', async() => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockResolvedValue(status({
        Progress: 100, FileName: 'x.zip', BundleName: 'rancher-bundle-other'
      }));
      await t.advance(GRACE_MS);
      expect(t.client.diagnose).toHaveBeenCalledTimes(1);
      expect(t.last()).toMatchObject({
        state: 'collecting', progress: 0, waiting: { code: 'podPending' }
      });
      expect(t.last().fileName).toBeUndefined();
    });

    it.each([
      ['this run', 'rancher-bundle-mine'],
      ['an older image that does not say', undefined],
    ] as const)('a status of %s is an answer', async(_what, BundleName) => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockResolvedValue(status({
        Progress: 100, FileName: 'x.zip', BundleName
      }));
      await t.advance(POLL_MS);
      expect(t.last()).toMatchObject({ state: 'ready', fileName: 'x.zip' });
      // Once, to confirm the run still exists before the bundle is offered.
      expect(t.client.diagnose).toHaveBeenCalledTimes(1);
    });
  });

  describe('failures Kubernetes may recover from', () => {
    it.each(['podCreateFailed', 'imagePull'] as const)('%s fails only when two diagnoses in a row agree', async(code) => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({
        state: 'failed', code, detail: 'webhook timeout'
      });
      await t.advance(GRACE_MS);
      expect(t.client.diagnose).toHaveBeenCalledTimes(1);
      expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code, detail: 'webhook timeout' } });

      await t.advance(POLL_MS);
      expect(t.client.diagnose).toHaveBeenCalledTimes(2);
      expect(t.last()).toMatchObject({
        state: 'error', errorCode: code, error: 'webhook timeout'
      });
    });

    it('does not confirm a failure across a different diagnosis in between', async() => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose
        .mockResolvedValueOnce({ state: 'failed', code: 'imagePull' })
        .mockResolvedValueOnce({ state: 'failed', code: 'podCreateFailed' })
        .mockResolvedValueOnce({ state: 'starting', code: 'starting' })
        .mockResolvedValueOnce({ state: 'failed', code: 'imagePull' })
        .mockResolvedValueOnce({ state: 'failed', code: 'imagePull' });
      await t.advance(GRACE_MS + POLL_MS * 3);
      expect(t.client.diagnose).toHaveBeenCalledTimes(4);
      expect(t.last().state).toBe('collecting');
      await t.advance(POLL_MS);
      expect(t.last()).toMatchObject({ state: 'error', errorCode: 'imagePull' });
    });

    it('does not confirm a failure across an answer from the manager', async() => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({ state: 'failed', code: 'imagePull' });
      await t.advance(GRACE_MS);
      t.client.getStatus.mockResolvedValueOnce(status({ Progress: 5 }));
      await t.advance(POLL_MS);
      // The grace period starts again, then the first diagnosis is only a warning.
      await t.advance(GRACE_MS);
      expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'imagePull' } });
    });

    it('starts a new run without the previous run\'s diagnosis', async() => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({ state: 'failed', code: 'imagePull' });
      await t.advance(GRACE_MS);
      await t.runner.start({});
      await t.advance(GRACE_MS);
      expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'imagePull' } });
    });
  });

  describe('a running manager that does not answer', () => {
    it('waits while it is Running, then fails with notAnswering', async() => {
      const t = setup();

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({ state: 'running', code: 'running' });
      await t.advance(NOT_ANSWERING_MS);
      expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'running' } });
      await t.advance(POLL_MS);
      expect(t.last()).toMatchObject({ state: 'error', errorCode: 'notAnswering' });
      expect(t.timers.size).toBe(0);
    });

    it('measures from the last answer, not from the start', async() => {
      const t = setup({ maxWaitMs: NOT_ANSWERING_MS * 10 });

      await t.runner.start({});
      t.client.getStatus.mockResolvedValue(status({ Progress: 10 }));
      await t.advance(NOT_ANSWERING_MS);
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({ state: 'running', code: 'running' });
      await t.advance(NOT_ANSWERING_MS - POLL_MS);
      expect(t.last().state).toBe('collecting');
      await t.advance(POLL_MS * 2);
      expect(t.last()).toMatchObject({ state: 'error', errorCode: 'notAnswering' });
    });

    it('defaults to five minutes', async() => {
      const t = setup({ notAnsweringMs: undefined, maxWaitMs: 60 * 60 * 1000 });

      await t.runner.start({});
      t.client.getStatus.mockRejectedValue(new Error('503'));
      t.client.diagnose.mockResolvedValue({ state: 'running', code: 'running' });
      await t.advance(5 * 60 * 1000 - POLL_MS);
      expect(t.last().state).toBe('collecting');
      await t.advance(POLL_MS * 2);
      expect(t.last()).toMatchObject({ state: 'error', errorCode: 'notAnswering' });
    });
  });

  it('uses real timers by default', async() => {
    jest.useFakeTimers();
    try {
      const client = {
        startCollection: jest.fn((): Promise<string> => Promise.resolve('b')),
        getStatus:       jest.fn((): Promise<BundleStatus> => Promise.resolve(status({ Progress: 100, FileName: 'f.zip' }))),
        diagnose:        jest.fn((): Promise<ManagerDiagnosis> => Promise.resolve({ state: 'starting', code: 'starting' })),
        cleanup:         jest.fn((): Promise<void> => Promise.resolve()),
        bundleName:      'b',
      };
      const updates: RunSnapshot[] = [];
      const runner = new CollectionRunner(client, (s) => updates.push(s));

      await runner.start({});
      expect(client.getStatus).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(3000);
      expect(client.getStatus).toHaveBeenCalledTimes(1);
      expect(runner.snapshot.state).toBe('ready');
      expect(jest.getTimerCount()).toBe(1); // the slow ready-watch
      runner.stop();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('secret scan findings', () => {
  it('passes the manager scan count to the snapshot when the image reports it', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({
      Progress: 100, FileName: 'b.zip', SecretScanFindings: 3
    }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({ state: 'ready', secretFindings: 3 });
  });

  it('leaves it unset for images that do not report it', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({ Progress: 100, FileName: 'b.zip' }));
    await t.advance(POLL_MS);
    expect(t.last().secretFindings).toBeUndefined();
    expect(t.last().nodeErrors).toBeUndefined();
  });

  it('passes node collection errors to the snapshot, at most 20', async() => {
    const t = setup();
    const errs = Array.from({ length: 25 }, (_, i) => `node-${ i }: timed out`);

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({
      Progress: 100, FileName: 'b.zip', NodeErrors: errs
    }));
    await t.advance(POLL_MS);
    expect(t.last().nodeErrors).toStrictEqual(errs.slice(0, 20));
  });
});

describe('ready-watch edge cases', () => {
  const WATCH_MS = 30000;

  async function ready(opts: RunnerOptions = {}) {
    const t = setup(opts);

    await t.runner.start({});
    t.client.getStatus.mockResolvedValueOnce(status({
      Progress: 100, FileName: 'b.zip', FileSize: 10
    }));
    await t.advance(POLL_MS);
    expect(t.last().state).toBe('ready');
    // Forget the check that the run exists, made before the bundle was offered.
    t.client.diagnose.mockClear();

    return t;
  }

  it('stays ready while every diagnose times out', async() => {
    const t = await ready();

    t.client.diagnose.mockImplementation(() => new Promise<ManagerDiagnosis>(() => undefined));
    await t.advance((WATCH_MS + REQUEST_MS) * 6);
    expect(t.last()).toMatchObject({ state: 'ready', fileName: 'b.zip' });
    expect(t.client.getStatus).toHaveBeenCalledTimes(1);
  });

  it('stays ready while every diagnose rejects, and still notices the run disappearing', async() => {
    const t = await ready();

    t.client.diagnose.mockRejectedValue(new Error('tunnel down'));
    await t.advance(WATCH_MS * 5);
    expect(t.last().state).toBe('ready');
    t.client.diagnose.mockResolvedValue({ state: 'gone', code: 'jobGone' });
    await t.advance(WATCH_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'jobGone' });
    expect(t.timers.size).toBe(0);
  });

  it('stays ready while a diagnose answers only after the request timeout, then reports gone', async() => {
    const t = await ready();
    const late: Array<(d: ManagerDiagnosis) => void> = [];

    t.client.diagnose.mockImplementation(() => new Promise<ManagerDiagnosis>((resolve) => late.push(resolve)));
    await t.advance(WATCH_MS + REQUEST_MS);
    // the answer arrives after the watch gave up on it: it is not acted upon
    late[0]({ state: 'gone', code: 'jobGone' });
    await t.advance(1);
    expect(t.last().state).toBe('ready');
    t.client.diagnose.mockResolvedValue({ state: 'gone', code: 'jobGone' });
    await t.advance(WATCH_MS * 2);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'jobGone' });
  });

  it('a failed diagnosis while ready ends the run with its code and detail', async() => {
    const t = await ready();

    t.client.diagnose.mockResolvedValue({
      state: 'failed', code: 'collectorStopped', detail: 'OOMKilled 137'
    });
    await t.advance(WATCH_MS);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: 'collectorStopped', error: 'OOMKilled 137'
    });
  });

  it('starting/running diagnoses while ready change nothing', async() => {
    const t = await ready();

    t.client.diagnose.mockResolvedValueOnce({ state: 'running', code: 'running' });
    t.client.diagnose.mockResolvedValueOnce({
      state: 'starting', code: 'starting', detail: 'Pending'
    });
    await t.advance(WATCH_MS * 2);
    expect(t.last()).toMatchObject({ state: 'ready', progress: 100 });
    expect(t.last().waiting).toBeUndefined();
  });

  it('stop() while a watch diagnose is open ignores its answer', async() => {
    const t = await ready();
    let settle: (d: ManagerDiagnosis) => void = () => undefined;

    t.client.diagnose.mockReturnValueOnce(new Promise<ManagerDiagnosis>((resolve) => {
      settle = resolve;
    }));
    await t.advance(WATCH_MS);
    t.runner.stop();
    settle({ state: 'gone', code: 'jobGone' });
    await t.advance(WATCH_MS * 3);
    expect(t.last().state).toBe('ready');
    expect(t.timers.size).toBe(0);
  });

  // K11: watch() sends a new diagnose every watchMs even while the previous one was never
  // answered (unlike tick(), it does not check `outstanding`), so a broken tunnel piles up
  // open requests for as long as the dialog shows a finished bundle (collection-runner.ts,
  // watch()). Fixed: watch() skips a round while a request is outstanding.
  it('K11: sends no new diagnose while the previous watch diagnose is still open', async() => {
    const t = await ready();

    t.client.diagnose.mockImplementation(() => new Promise<ManagerDiagnosis>(() => undefined));
    await t.advance((WATCH_MS + REQUEST_MS) * 6);
    expect(t.client.diagnose).toHaveBeenCalledTimes(1);
  });
});

describe('diagnose timing out repeatedly while collecting', () => {
  it('a diagnose that always answers after the request timeout never fails the run before the deadline', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    // every diagnosis is answered, but only after its request timeout fired
    t.client.diagnose.mockImplementation(() => {
      const d = deferred<ManagerDiagnosis>();

      t.schedule(() => d.resolve({ state: 'gone', code: 'jobGone' }), REQUEST_MS + 1);

      return d.promise;
    });
    await t.advance(MAX_WAIT_MS - 1);
    expect(t.last().state).toBe('collecting');
    expect(t.client.diagnose.mock.calls.length).toBeGreaterThan(1);
    await t.advance(2);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'timeout' });
  });

  it('confirms a retried failure only when two answered diagnoses agree, ignoring timed out ones in between', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose
      .mockResolvedValueOnce({
        state: 'failed', code: 'imagePull', detail: 'ErrImagePull'
      })
      .mockImplementationOnce(() => new Promise<ManagerDiagnosis>((_resolve, reject) => {
        t.schedule(() => reject(new Error('late')), REQUEST_MS + 1);
      }))
      .mockResolvedValue({
        state: 'failed', code: 'imagePull', detail: 'ImagePullBackOff'
      });
    await t.advance(GRACE_MS);
    expect(t.last().state).toBe('collecting');
    expect(t.last().waiting).toMatchObject({ code: 'imagePull' });
    await t.advance(REQUEST_MS + POLL_MS * 3);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: 'imagePull', error: 'ImagePullBackOff'
    });
  });
});

describe('unschedulable manager', () => {
  const unschedulable = {
    state: 'starting', code: 'unschedulable', detail: '0/3 nodes are available'
  } as ManagerDiagnosis;

  it('ends the run after unschedulableMs instead of waiting for the deadline', async() => {
    const t = setup({ unschedulableMs: 20000 });

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValue(unschedulable);
    await t.advance(GRACE_MS + 19000);
    expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'unschedulable' } });
    await t.advance(3000);
    expect(t.last()).toMatchObject({
      state: 'error', errorCode: 'unschedulable', error: '0/3 nodes are available'
    });
  });

  it('starts counting again when the manager was scheduled in between', async() => {
    const t = setup({ unschedulableMs: 20000 });

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValue(unschedulable);
    await t.advance(GRACE_MS + 15000);
    t.client.diagnose.mockResolvedValueOnce({ state: 'starting', code: 'starting' });
    await t.advance(POLL_MS);
    await t.advance(15000);
    expect(t.last().state).toBe('collecting');
  });

  it('defaults to ten minutes', async() => {
    const t = setup({ maxWaitMs: 60 * 60 * 1000 });

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValue(unschedulable);
    await t.advance(GRACE_MS + 9 * 60 * 1000);
    expect(t.last().state).toBe('collecting');
    await t.advance(2 * 60 * 1000);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'unschedulable' });
  });
});

describe('core-only collection', () => {
  it('marks the snapshot when the start could not discover the API', async() => {
    const t = setup();

    (t.client as unknown as { discoveryFailed: boolean }).discoveryFailed = true;
    await t.runner.start({});
    expect(t.last()).toMatchObject({ state: 'collecting', coreOnly: true });
  });

  it('does not mark it otherwise', async() => {
    const t = setup();

    await t.runner.start({});
    expect(t.last().coreOnly).toBeUndefined();
  });
});

describe('timeout and expiration from the dialog', () => {
  it('ends the collection after timeoutMinutes, removes the collector, and shows the deadline as timeout + expiration', async() => {
    const t = setup({ maxWaitMs: 10 * 60 * 60 * 1000 });

    t.client.getStatus.mockResolvedValue(status({ Progress: 10, Phase: 'cluster bundle' }));
    await t.runner.start({ timeoutMinutes: 2, expirationMinutes: 3 });
    expect(t.last().deadlineAt).toBe(START_TIME + 5 * 60 * 1000);
    await t.advance(2 * 60 * 1000 - 1000);
    expect(t.last().state).toBe('collecting');
    expect(t.client.cleanup).not.toHaveBeenCalled();
    await t.advance(2000);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: 'timeout' });
    expect(t.client.cleanup).toHaveBeenCalledTimes(1);
  });

  it('caps the run at the maximum deadline', async() => {
    const t = setup({ maxWaitMs: 10 * 60 * 60 * 1000 });

    await t.runner.start({ timeoutMinutes: 500, expirationMinutes: 500 });
    expect(t.last().deadlineAt).toBe(START_TIME + 6 * 60 * 60 * 1000);
  });

  it('does not end a ready run at the timeout', async() => {
    const t = setup({ maxWaitMs: 10 * 60 * 60 * 1000 });

    t.client.getStatus.mockResolvedValue(status({
      Progress: 100, Phase: 'done', FileName: 'b.zip'
    }));
    await t.runner.start({ timeoutMinutes: 2, expirationMinutes: 30 });
    await t.advance(POLL_MS);
    expect(t.last().state).toBe('ready');
    await t.advance(3 * 60 * 1000);
    expect(t.last().state).toBe('ready');
    expect(t.client.cleanup).not.toHaveBeenCalled();
  });
});

// A7: a manager pod that is terminating still answers /status for a moment after its namespace or
// Job was deleted; the bundle must not be offered then.
describe('ready only while the run exists', () => {
  it.each([
    ['its namespace or Job was removed', { state: 'gone', code: 'jobGone' }],
    ['its Job stopped', { state: 'failed', code: 'collectorStopped' }],
  ] as const)('reports the run as removed, not ready, when %s', async(_what, diagnosis) => {
    const t = setup();

    await t.runner.start({});
    t.client.diagnose.mockResolvedValue(diagnosis as ManagerDiagnosis);
    t.client.getStatus.mockResolvedValue(status({ Progress: 100, FileName: 'x.zip' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({ state: 'error', errorCode: diagnosis.code });
    expect(t.updates.some((u) => u.state === 'ready')).toBe(false);
  });

  it('offers the bundle when the check cannot be answered', async() => {
    const t = setup();

    await t.runner.start({});
    t.client.diagnose.mockRejectedValue(new Error('tunnel down'));
    t.client.getStatus.mockResolvedValue(status({ Progress: 100, FileName: 'x.zip' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({ state: 'ready' });
  });
});

// R3-9: the Job's second retry waits 20 s, as long as the unreachable grace; the run must keep
// waiting through it instead of ending.
describe('a manager restarted by the Job', () => {
  it('keeps waiting while the Job replaces a stopped manager, and goes on when the new one answers', async() => {
    const t = setup({ unreachableGraceMs: 20000 });

    await t.runner.start({});
    t.client.getStatus.mockRejectedValue(new Error('503'));
    t.client.diagnose.mockResolvedValue({
      state: 'starting', code: 'restarting', detail: 'Error 143'
    });
    await t.advance(20000 + POLL_MS * 2);
    expect(t.last()).toMatchObject({ state: 'collecting', waiting: { code: 'restarting', detail: 'Error 143' } });
    t.client.diagnose.mockResolvedValue({ state: 'starting', code: 'podPending' });
    await t.advance(20000);
    expect(t.last().state).toBe('collecting');
    t.client.getStatus.mockResolvedValue(status({ Progress: 40, Phase: 'cluster bundle' }));
    await t.advance(POLL_MS);
    expect(t.last()).toMatchObject({
      state: 'collecting', progress: 40, waiting: undefined
    });
    expect(t.updates.some((u) => u.state === 'error')).toBe(false);
  });
});

