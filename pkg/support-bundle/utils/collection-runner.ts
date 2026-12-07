import type {
  BundleManagerClient, BundleOptions, BundleStatus, ManagerDiagnosis, DiagnosisCode
} from './bundle-manager';
import { BundleError, RUN_DEADLINE_SECONDS, errorText, runDeadlineSeconds } from './bundle-manager';

export type RunState = 'idle' | 'starting' | 'collecting' | 'ready' | 'error';

/**
 * Why a run failed. The dialog maps each to a translation; `error` carries text from the cluster
 * or the collector (shown verbatim, it is not ours to translate).
 */
export type RunErrorCode =
  'start' | 'collector' | 'timeout' | 'notAnswering' | 'busy' | 'invalidNamespace' | 'forbidden' | 'webhook' | 'psaDenied' | 'noNode' | DiagnosisCode;

/** Start errors the dialog explains specifically; anything else is a generic `start` error. */
const START_CODES: RunErrorCode[] = ['busy', 'invalidNamespace', 'forbidden', 'webhook', 'psaDenied', 'noNode'];

/**
 * Failures Kubernetes may still recover from (a webhook timeout, a registry hiccup): only fatal
 * when two diagnoses in a row agree.
 */
const RETRIED_CODES: DiagnosisCode[] = ['podCreateFailed', 'imagePull'];

export interface RunSnapshot {
  state: RunState;
  progress: number;
  /** Manager phase (`init`, `cluster bundle`, `node bundle`, ...) while it answers. */
  phase?: string;
  /** While the manager does not answer: what the cluster says about it. */
  waiting?: { code: DiagnosisCode; detail?: string };
  errorCode?: RunErrorCode;
  error?: string;
  fileName?: string;
  fileSize?: number;
  /** When the cluster stops the collector at the latest (ms since epoch). */
  deadlineAt?: number;
  /** Credential-shaped strings the manager's scan found (fork image only). */
  secretFindings?: number;
  nodeErrors?: string[];
  /** API discovery failed at the start: the manager may read core resources only. */
  coreOnly?: boolean;
}

type Client = Pick<BundleManagerClient, 'startCollection' | 'getStatus' | 'diagnose' | 'cleanup' | 'bundleName'> &
  Partial<Pick<BundleManagerClient, 'discoveryFailed'>>;

export interface RunnerOptions {
  pollMs?: number;
  /** While a finished bundle waits for download: how often to check that the run still exists. */
  watchMs?: number;
  /** How long the manager may be unreachable before we ask the cluster why. */
  unreachableGraceMs?: number;
  /** Give up after this long, whatever the state. */
  maxWaitMs?: number;
  /** Per-request limit for status and diagnosis calls. */
  requestTimeoutMs?: number;
  /** How long a Running manager may stay unreachable before the run fails. */
  notAnsweringMs?: number;
  /** How long the manager may stay unschedulable before the run fails (default 10 minutes). */
  unschedulableMs?: number;
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
}

const TIMED_OUT = Symbol('timed out');

/**
 * Drives one collection: start, poll `/status` (never two polls at once), explain a manager that
 * does not answer, stop on fatal states, and give up at a deadline. UI-free so it can be tested.
 *
 * Every start/stop bumps a generation number; results that arrive for an older generation are
 * dropped, so a slow poll or a superseded start can never leak into the current run.
 */
export class CollectionRunner {
  private client: Client;
  private onUpdate: (s: RunSnapshot) => void;
  private pollMs: number;
  private watchMs: number;
  private graceMs: number;
  private maxWaitMs: number;
  /** This run's collection timeout: the start's `timeoutMinutes`, or `maxWaitMs`. */
  private runWaitMs = 0;
  private requestTimeoutMs: number;
  private notAnsweringMs: number;
  private unschedulableMs: number;
  /** When the current unbroken series of `unschedulable` diagnoses began. */
  private unschedulableSince: number | null = null;
  /** Code of the previous diagnosis, to confirm retried failures. */
  private lastDiagnosis: DiagnosisCode | null = null;
  private now: () => number;
  private schedule: (fn: () => void, ms: number) => unknown;
  private cancel: (handle: unknown) => void;

  private generation = 0;
  private running = false;
  private pollTimer: unknown = null;
  private deadlineTimer: unknown = null;
  private startedAt = 0;
  private lastAnswerAt = 0;
  private starting: Promise<unknown> | null = null;
  /** Timers of `withTimeout`, cancelled on stop. */
  private requestTimers = new Set<unknown>();
  /** Requests the proxy has not answered yet; no new one is sent on top of them. */
  private outstanding = new Set<Promise<unknown>>();
  public snapshot: RunSnapshot = { state: 'idle', progress: 0 };

  constructor(client: Client, onUpdate: (s: RunSnapshot) => void, opts: RunnerOptions = {}) {
    this.client = client;
    this.onUpdate = onUpdate;
    this.pollMs = opts.pollMs ?? 3000;
    this.watchMs = opts.watchMs ?? 30000;
    this.graceMs = opts.unreachableGraceMs ?? 20000;
    this.maxWaitMs = opts.maxWaitMs ?? RUN_DEADLINE_SECONDS * 1000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30000;
    this.notAnsweringMs = opts.notAnsweringMs ?? 5 * 60 * 1000;
    this.unschedulableMs = opts.unschedulableMs ?? 10 * 60 * 1000;
    this.now = opts.now ?? (() => Date.now());
    this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancel = opts.cancel ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  get active(): boolean {
    return this.running;
  }

  private update(gen: number, patch: Partial<RunSnapshot>): void {
    if (gen !== this.generation) {
      return;
    }
    this.snapshot = { ...this.snapshot, ...patch };
    this.onUpdate(this.snapshot);
  }

  private fail(gen: number, errorCode: RunErrorCode, error?: string): void {
    if (gen !== this.generation) {
      return;
    }
    this.stop();
    // stop() bumped the generation; publish the error for the run that just ended.
    this.snapshot = {
      ...this.snapshot, state: 'error', errorCode, error, waiting: undefined
    };
    this.onUpdate(this.snapshot);
    if (errorCode === 'timeout') {
      // The time the user allowed is over: remove the collector now rather than at the deadline.
      // Best effort; closing the dialog tries again.
      this.client.cleanup().catch(() => undefined);
    }
  }

  /** Resolves to `TIMED_OUT` instead of hanging on a request the proxy never answers. */
  private withTimeout<T>(p: Promise<T>): Promise<T | typeof TIMED_OUT> {
    const tracked: Promise<T> = p.finally(() => {
      this.outstanding.delete(tracked);
    });

    this.outstanding.add(tracked);
    tracked.catch(() => undefined);

    return new Promise((resolve, reject) => {
      const h = this.schedule(() => {
        this.requestTimers.delete(h);
        resolve(TIMED_OUT);
      }, this.requestTimeoutMs);

      this.requestTimers.add(h);
      tracked.then((v) => {
        this.cancel(h);
        this.requestTimers.delete(h);
        resolve(v);
      }, (e) => {
        this.cancel(h);
        this.requestTimers.delete(h);
        reject(e);
      });
    });
  }

  async start(options: BundleOptions): Promise<boolean> {
    this.stop();
    const gen = this.generation;

    this.running = true;
    this.snapshot = { state: 'starting', progress: 0 };
    this.lastDiagnosis = null;
    this.unschedulableSince = null;
    this.onUpdate(this.snapshot);

    const starting = this.client.startCollection(options);

    this.starting = starting.catch(() => undefined);

    try {
      await starting;
    } catch (e) {
      const code: RunErrorCode = e instanceof BundleError && START_CODES.includes(e.code as RunErrorCode) ? e.code as RunErrorCode : 'start';

      this.fail(gen, code, errorText(e) || undefined);

      return false;
    } finally {
      if (this.starting && gen === this.generation) {
        this.starting = null;
      }
    }
    if (gen !== this.generation) {
      return false; // stopped or superseded while starting
    }
    this.startedAt = this.now();
    this.lastAnswerAt = this.startedAt;
    // With a timeout and expiration from the dialog the Job lives for their sum (capped); the
    // collection itself gets the timeout. Without them, both are `maxWaitMs`.
    const custom = !!(options.timeoutMinutes || options.expirationMinutes);
    const deadlineMs = custom ? runDeadlineSeconds(options.timeoutMinutes, options.expirationMinutes) * 1000 : this.maxWaitMs;

    this.runWaitMs = options.timeoutMinutes && options.timeoutMinutes > 0 ? Math.min(options.timeoutMinutes * 60000, deadlineMs) : Math.min(this.maxWaitMs, deadlineMs);
    this.deadlineTimer = this.schedule(() => {
      this.deadlineTimer = null;
      this.fail(gen, 'timeout');
    }, this.runWaitMs);
    this.update(gen, {
      state: 'collecting', deadlineAt: this.startedAt + deadlineMs, ...(this.client.discoveryFailed ? { coreOnly: true } : {})
    });
    this.next(gen);

    return true;
  }

  stop(): void {
    this.generation++;
    this.running = false;
    if (this.pollTimer !== null) {
      this.cancel(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.deadlineTimer !== null) {
      this.cancel(this.deadlineTimer);
      this.deadlineTimer = null;
    }
    this.requestTimers.forEach((h) => this.cancel(h));
    this.requestTimers.clear();
  }

  /**
   * Stops polling and removes everything the run created. If the run is still being deployed,
   * waits for that to finish first, so nothing is created after the cleanup.
   */
  /** Throws when something could not be removed (`BundleError('cleanup')`). */
  async abort(): Promise<void> {
    const pending = this.starting;

    this.stop();
    if (pending) {
      await pending;
    }
    await this.client.cleanup();
  }

  /**
   * A finished bundle can still disappear before it is downloaded: another collection replaced the
   * run, an administrator deleted it, or the deadline passed. Check now and then, and say so.
   */
  private watch(gen: number): void {
    this.pollTimer = this.schedule(async() => {
      this.pollTimer = null;
      if (gen !== this.generation) {
        return;
      }
      // As in tick(): a diagnose the proxy never answered is still open; don't pile another on it.
      if (this.outstanding.size) {
        this.watch(gen);

        return;
      }
      let d: ManagerDiagnosis | typeof TIMED_OUT | undefined;

      try {
        d = await this.withTimeout(this.client.diagnose());
      } catch {
        d = undefined;
      }
      if (gen !== this.generation) {
        return;
      }
      if (d && d !== TIMED_OUT && (d.state === 'gone' || d.state === 'failed')) {
        this.fail(gen, d.code, d.detail);

        return;
      }
      this.watch(gen);
    }, this.watchMs);
  }

  private next(gen: number): void {
    if (gen !== this.generation) {
      return;
    }
    this.pollTimer = this.schedule(() => {
      this.pollTimer = null;
      this.tick(gen).finally(() => this.next(gen));
    }, this.pollMs);
  }

  /** One poll of the run `gen`. Public for tests. */
  async tick(gen: number = this.generation): Promise<void> {
    if (gen !== this.generation || !this.running) {
      return;
    }
    // A request the proxy never answered is still open: don't pile another one on top of it.
    // The deadline timer still ends the run if this never clears.
    if (this.outstanding.size) {
      return;
    }
    if (this.now() - this.startedAt > this.runWaitMs) {
      this.fail(gen, 'timeout');

      return;
    }

    let status: BundleStatus | typeof TIMED_OUT | undefined;

    try {
      status = await this.withTimeout(this.client.getStatus());
    } catch {
      status = undefined;
    }
    if (gen !== this.generation) {
      return;
    }

    // A manager of another run (older image without BundleName answers for whatever run it is) is
    // not an answer for this one.
    const own = !!status && status !== TIMED_OUT && typeof status === 'object' && 'Progress' in status &&
      (!status.BundleName || !this.client.bundleName || status.BundleName === this.client.bundleName);

    if (own && status && status !== TIMED_OUT) {
      this.lastAnswerAt = this.now();
      this.lastDiagnosis = null;
      this.unschedulableSince = null;
      if (status.Error) {
        this.fail(gen, 'collector', status.ErrorMessage || undefined);

        return;
      }
      const ready = status.Progress >= 100 && !!status.FileName;

      this.update(gen, {
        progress: Math.max(0, Math.min(100, status.Progress || 0)),
        phase:    status.Phase || this.snapshot.phase,
        waiting:  undefined,
        fileName: status.FileName || this.snapshot.fileName,
        fileSize: status.FileSize || this.snapshot.fileSize,
        ...(typeof status.SecretScanFindings === 'number' ? { secretFindings: status.SecretScanFindings } : {}),
        ...(Array.isArray(status.NodeErrors) && status.NodeErrors.length ? { nodeErrors: status.NodeErrors.slice(0, 20).map(String) } : {}),
      });
      if (ready) {
        // A manager pod that is terminating (its namespace or Job was deleted) still answers for a
        // moment: only offer the bundle while the run itself still exists.
        let d: ManagerDiagnosis | typeof TIMED_OUT | undefined;

        try {
          d = await this.withTimeout(this.client.diagnose());
        } catch {
          d = undefined;
        }
        if (gen !== this.generation) {
          return;
        }
        if (d && d !== TIMED_OUT && (d.state === 'gone' || d.state === 'failed')) {
          this.fail(gen, d.code, d.detail);

          return;
        }
        this.update(gen, { state: 'ready', progress: 100 });
        this.stop();
        this.watch(this.generation);
      }

      return;
    }

    // No answer from the manager: ask the cluster why, once the grace period is over.
    if (this.now() - this.lastAnswerAt < this.graceMs) {
      return;
    }

    let d: ManagerDiagnosis | typeof TIMED_OUT | undefined;

    try {
      d = await this.withTimeout(this.client.diagnose());
    } catch {
      d = undefined;
    }
    if (gen !== this.generation || !d || d === TIMED_OUT) {
      return;
    }
    const confirmed = !RETRIED_CODES.includes(d.code) || this.lastDiagnosis === d.code;

    this.lastDiagnosis = d.code;
    if (d.code !== 'unschedulable') {
      this.unschedulableSince = null;
    } else if (this.unschedulableSince === null) {
      this.unschedulableSince = this.now();
    } else if (this.now() - this.unschedulableSince >= this.unschedulableMs) {
      // No node will take the manager (taints, resources, affinity): don't wait the full deadline.
      this.fail(gen, 'unschedulable', d.detail);

      return;
    }
    if ((d.state === 'failed' && confirmed) || d.state === 'gone') {
      this.fail(gen, d.code, d.detail);

      return;
    }
    if (d.state === 'running' && this.now() - this.lastAnswerAt > this.notAnsweringMs) {
      // Running, but unreachable through the API server (CNI / tunnel trouble), or a manager
      // that failed before it started serving.
      this.fail(gen, 'notAnswering', d.detail);

      return;
    }
    this.update(gen, { waiting: { code: d.code, detail: d.detail } });
  }
}
