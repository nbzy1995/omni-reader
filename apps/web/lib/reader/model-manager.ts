import type { BrowserVoiceState } from './browser-voice';
import type { ProviderSettings } from './provider';

export type ModelAction = 'install' | 'load' | 'unload' | 'remove' | 'cancel' | 'retry';
export type ModelStatus = BrowserVoiceState['status'] | 'checking' | 'unavailable';
export interface ModelState {
  model: string;
  status: ModelStatus;
  progress: number;
  totalBytes?: number;
  persistent?: boolean;
  installed?: boolean;
  indeterminate?: boolean;
  error?: string;
  phase?: string;
  component?: string;
  alignmentRetry?: { attempt: number; maxAttempts: number };
  warmupTiming?: 'model' | 'forced-alignment' | 'verified-passage';
  counts?: { completed: number; total: number; unit: string };
  failure?: {
    code?: string;
    phase?: string;
    component?: string;
    diagnostics?: string;
    python?: string;
  };
  capabilities?: Partial<Record<Exclude<ModelAction, 'retry'>, boolean>>;
  precision?: string;
  voices?: string[];
  voice?: string;
  action?: Exclude<ModelAction, 'retry'>;
  retryAction?: Exclude<ModelAction, 'retry'>;
  activeJob?: {
    id: string;
    model: string;
    action: Exclude<ModelAction, 'retry' | 'cancel'>;
    cancellable: boolean;
  };
}

interface NativeState {
  id: string;
  state: Exclude<ModelStatus, 'checking'>;
  installed: boolean;
  ready: boolean;
  warmupTiming?: ModelState['warmupTiming'] | null;
  progress?: {
    completed?: number;
    total?: number;
    phase?: string;
    component?: string;
    unit?: string;
    attempt?: number;
    maxAttempts?: number;
  } | null;
  error?: {
    code?: string;
    message?: string;
    phase?: string;
    component?: string;
    diagnostics?: string;
    environment?: { python?: string };
  } | null;
  capabilities?: ModelState['capabilities'];
  precision?: string;
  voices?: unknown;
  voice?: unknown;
  activeJob?: ModelState['activeJob'] | null;
}

const nativeIds = new Set(['kokoro', 'qwen3-0.6b', 'qwen3-1.7b']);
const installRepairCodes = new Set(['RUNTIME_PYTHON_UNSUPPORTED', 'VERIFIER_UNAVAILABLE']);
const nativeStates = new Set([
  'not-installed',
  'installing',
  'installed',
  'loading',
  'ready',
  'error',
  'unavailable',
]);
const busy = (state: ModelState) => state.status === 'installing' || state.status === 'loading';
const cancelled = () => new DOMException('Cancelled', 'AbortError');
class NativeModelError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
    readonly failure?: ModelState['failure'],
  ) {
    super(message);
  }
}

function readFailure(value: unknown): ModelState['failure'] {
  if (!value || typeof value !== 'object') return undefined;
  const error = value as NonNullable<NativeState['error']>;
  const text = (value: unknown, limit = 100) =>
    typeof value === 'string' ? value.slice(0, limit) : undefined;
  return {
    code: text(error.code),
    phase: text(error.phase),
    component: text(error.component),
    diagnostics: text(error.diagnostics, 12_000),
    python: text(error.environment?.python),
  };
}
interface Mutation {
  action: Exclude<ModelAction, 'retry'>;
  promise: Promise<ModelState>;
}
interface Selection {
  settings: ProviderSettings;
  update: (state: ModelState) => void;
  mutation?: Mutation;
}
interface Release {
  settings: ProviderSettings;
  state?: ModelState;
  mutation?: Mutation;
}

function readState(body: unknown, model: string): ModelState {
  const raw = body as Partial<NativeState> | null;
  if (
    !raw ||
    raw.id !== model ||
    !nativeStates.has(raw.state || '') ||
    typeof raw.installed !== 'boolean' ||
    typeof raw.ready !== 'boolean'
  ) {
    throw new Error('The local runtime returned an invalid model state.');
  }
  if (raw.state === 'ready' && (!raw.ready || !raw.installed))
    throw new Error('The local runtime has not finished loading this model.');
  const completed = raw.progress?.completed;
  const total = raw.progress?.total;
  const known =
    typeof completed === 'number' &&
    Number.isFinite(completed) &&
    typeof total === 'number' &&
    Number.isFinite(total) &&
    total > 0;
  const text = (value: unknown, limit = 100) =>
    typeof value === 'string' ? value.slice(0, limit) : undefined;
  const job = raw.activeJob;
  const activeJob =
    job &&
    typeof job.id === 'string' &&
    !!job.id &&
    typeof job.model === 'string' &&
    ['install', 'load', 'unload', 'remove'].includes(job.action) &&
    typeof job.cancellable === 'boolean'
      ? job
      : undefined;
  const attempt = raw.progress?.attempt;
  const maxAttempts = raw.progress?.maxAttempts;
  const alignmentRetry =
    raw.progress?.phase === 'alignment' &&
    Number.isSafeInteger(attempt) &&
    Number.isSafeInteger(maxAttempts) &&
    attempt! > 0 &&
    maxAttempts! >= attempt! &&
    maxAttempts! <= 100
      ? { attempt: attempt!, maxAttempts: maxAttempts! }
      : undefined;
  return {
    model,
    status: raw.state as ModelStatus,
    warmupTiming:
      raw.state === 'ready' &&
      ['model', 'forced-alignment', 'verified-passage'].includes(raw.warmupTiming ?? '')
        ? (raw.warmupTiming as ModelState['warmupTiming'])
        : undefined,
    installed: raw.installed,
    activeJob,
    action: activeJob?.model === model ? activeJob.action : undefined,
    progress: known ? Math.max(0, Math.min(100, (completed! / total!) * 100)) : 0,
    indeterminate: !known,
    persistent: true,
    totalBytes: raw.progress?.unit === 'bytes' && known ? total : undefined,
    error: typeof raw.error?.message === 'string' ? raw.error.message : undefined,
    phase: text(raw.progress?.phase),
    component: text(raw.progress?.component),
    alignmentRetry,
    retryAction:
      raw.state === 'error' && installRepairCodes.has(raw.error?.code || '')
        ? 'install'
        : undefined,
    counts:
      known && typeof raw.progress?.unit === 'string'
        ? {
            completed: Math.max(0, Math.min(total!, completed!)),
            total: total!,
            unit: raw.progress.unit,
          }
        : undefined,
    failure: readFailure(raw.error),
    capabilities: raw.capabilities,
    precision: typeof raw.precision === 'string' ? raw.precision : undefined,
    voices: Array.isArray(raw.voices)
      ? raw.voices.filter((voice): voice is string => typeof voice === 'string' && !!voice.trim())
      : undefined,
    voice: typeof raw.voice === 'string' ? raw.voice : undefined,
  };
}

/** The native adapter has the same lifecycle as the browser adapter. A remote
 * package check is never treated as proof that weights and a runtime are ready.
 * Poll only a running job; model changes invalidate every old response.
 */
export class NativeModelManager {
  private controller?: AbortController;
  private selection?: Selection;
  private last?: ModelState;
  private releases: Release[] = [];
  private releaseTasks = new Map<string, Promise<void>>();

  private base(settings: ProviderSettings) {
    if (!nativeIds.has(settings.model)) throw new Error('This local model is unavailable.');
    const base = settings.endpoint.trim().replace(/\/+$/, '');
    if (!base) throw new Error('The local runtime address is missing.');
    return `${base}/v1/models/${encodeURIComponent(settings.model)}`;
  }

  private async request(
    settings: ProviderSettings,
    signal: AbortSignal,
    action?: Exclude<ModelAction, 'retry'>,
    jobId?: string,
  ): Promise<ModelState> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 10_000);
    try {
      const response = await fetch(`${this.base(settings)}${action ? `/${action}` : ''}`, {
        signal: controller.signal,
        ...(action
          ? {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                voice: settings.voice,
                ...(action === 'cancel' && jobId ? { jobId } : {}),
              }),
            }
          : {}),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 404 || response.status === 405)
          throw new Error('Update the local runtime to manage models here.');
        const detail =
          body && typeof body === 'object' && 'detail' in body ? body.detail : undefined;
        const rawError =
          body && typeof body === 'object' && 'error' in body ? body.error : undefined;
        const failure = readFailure(rawError);
        throw new NativeModelError(
          typeof detail === 'string'
            ? detail
            : typeof rawError?.message === 'string'
              ? rawError.message
              : 'The local runtime could not complete this action.',
          failure?.code,
          response.status,
          failure,
        );
      }
      return readState(body, settings.model);
    } catch (cause) {
      if (controller.signal.aborted && !signal.aborted)
        throw new Error('The local runtime did not respond.');
      throw cause;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  private async delay(signal: AbortSignal) {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reject(cancelled());
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 750);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  /** A lifecycle POST keeps its acknowledgement even when its observer changes.
   * That acknowledgement identifies the exact job which a later Cancel owns.
   */
  private mutate(selection: Selection, action: Exclude<ModelAction, 'retry'>, jobId?: string) {
    const controller = new AbortController();
    const promise = this.request({ ...selection.settings }, controller.signal, action, jobId);
    selection.mutation = { action, promise };
    void promise.catch(() => {}); // A detached observer may no longer await it.
    return promise;
  }

  private async release(previous: Release) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      let next = previous.state;
      if (previous.mutation) {
        try {
          next = await previous.mutation.promise;
        } catch {
          next = undefined;
        }
      }
      if (!next || ['checking', 'error', 'unavailable'].includes(next.status))
        next = await this.request(previous.settings, controller.signal);
      const originalJob =
        next.activeJob?.model === previous.settings.model ? next.activeJob : undefined;
      if (busy(next) && originalJob?.cancellable) {
        try {
          next = await this.request(previous.settings, controller.signal, 'cancel', originalJob.id);
        } catch (cause) {
          // The old job ended and a different job now owns that model. Never
          // cancel the newer job merely because its model ID is the same.
          if (cause instanceof NativeModelError && cause.code === 'STALE_JOB') return;
          throw cause;
        }
      } else if (
        busy(next) &&
        !originalJob &&
        ['install', 'load'].includes(previous.mutation?.action || '')
      ) {
        // Compatibility with manager versions which predate activeJob IDs.
        next = await this.request(previous.settings, controller.signal, 'cancel');
      }
      while (busy(next)) {
        if (originalJob && next.activeJob && next.activeJob.id !== originalJob.id) return;
        await this.delay(controller.signal);
        next = await this.request(previous.settings, controller.signal);
      }
      if (next.status === 'ready') {
        next = await this.request(previous.settings, controller.signal, 'unload');
        while (busy(next)) {
          await this.delay(controller.signal);
          next = await this.request(previous.settings, controller.signal);
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  private flushReleases(endpoint: string): Promise<void> {
    const key = endpoint.trim().replace(/\/+$/, '');
    const pending = this.releaseTasks.get(key);
    if (pending) return pending;
    const task = (async () => {
      for (;;) {
        const previous = this.releases.find(
          (item) => item.settings.endpoint.trim().replace(/\/+$/, '') === key,
        );
        if (!previous) return;
        await this.release(previous);
        const index = this.releases.indexOf(previous);
        if (index >= 0) this.releases.splice(index, 1);
      }
    })();
    this.releaseTasks.set(key, task);
    void task
      .finally(() => {
        if (this.releaseTasks.get(key) === task) this.releaseTasks.delete(key);
      })
      .catch(() => {});
    return task;
  }

  private async run(action?: Exclude<ModelAction, 'retry'>) {
    if (!this.selection) return;
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    const selection = this.selection;
    const previousMutation = selection.mutation;
    const previousState = this.last;
    const isCurrent = () =>
      this.selection === selection && this.controller === controller && !controller.signal.aborted;
    if (action) {
      this.last = {
        ...this.last,
        model: selection.settings.model,
        status: action === 'install' ? 'installing' : 'loading',
        progress: 0,
        indeterminate: true,
        error: undefined,
        failure: undefined,
        retryAction: undefined,
        action,
        activeJob: action === 'install' || action === 'load' ? undefined : this.last?.activeJob,
        capabilities: {
          ...this.last?.capabilities,
          cancel: action === 'install' || action === 'load',
        },
      };
      selection.update(this.last);
    }
    try {
      await this.flushReleases(selection.settings.endpoint);
      if (!isCurrent()) return;
      let acknowledged: ModelState | undefined;
      if (previousMutation) {
        try {
          acknowledged = await previousMutation.promise;
        } catch {
          /* A fresh GET or explicit retry reconciles a failed request. */
        }
      }
      if (!isCurrent()) return;
      let jobId: string | undefined;
      if (action === 'cancel') {
        const known = [previousState?.activeJob, acknowledged?.activeJob].find(
          (job) => job?.model === selection.settings.model,
        );
        jobId = known?.id;
      }
      let next = action
        ? await this.mutate(selection, action, jobId)
        : await this.request(selection.settings, controller.signal);
      const observedAction =
        action ||
        (next.activeJob?.model === selection.settings.model ? next.activeJob.action : undefined);
      while (isCurrent()) {
        if (next.status === 'error' && observedAction)
          next = { ...next, retryAction: next.retryAction || observedAction };
        this.last = next;
        selection.update(next);
        if (!busy(next)) return;
        await this.delay(controller.signal);
        next = await this.request(selection.settings, controller.signal);
      }
    } catch (cause) {
      if (!isCurrent()) return;
      const error =
        cause instanceof TypeError
          ? 'Local runtime is not connected.'
          : cause instanceof Error
            ? cause.message
            : 'Could not reach the local runtime.';
      this.last = {
        ...this.last,
        model: selection.settings.model,
        status: action ? 'error' : 'unavailable',
        progress: 0,
        action: undefined,
        retryAction: action,
        error,
        failure: cause instanceof NativeModelError ? cause.failure : undefined,
        capabilities: previousState?.capabilities ?? this.last?.capabilities,
      };
      selection.update(this.last);
    }
  }

  inspect(settings: ProviderSettings, update: (state: ModelState) => void) {
    this.controller?.abort();
    this.selection = { settings: { ...settings }, update };
    this.last = undefined;
    update({ model: settings.model, status: 'checking', progress: 0, indeterminate: true });
    return this.run();
  }

  /** Reconcile only; never repeat a failed install/remove or release a model. */
  refresh() {
    if (!this.selection) return Promise.resolve();
    this.selection.update({
      ...this.last,
      model: this.selection.settings.model,
      status: 'checking',
      progress: 0,
      indeterminate: true,
    });
    return this.run();
  }

  act(action: ModelAction) {
    if (action === 'retry') {
      const failed = this.last?.retryAction;
      return failed ? this.run(failed) : this.refresh();
    }
    return this.run(action);
  }

  setVoice(voice: string) {
    if (this.selection) this.selection.settings = { ...this.selection.settings, voice };
  }

  /** Release jobs/runtimes before a later selection can be reported as Ready.
   * The job acknowledgement is retained until targeted cancellation finishes.
   */
  detach(release = false) {
    const previous = this.selection,
      state = this.last;
    this.controller?.abort();
    this.controller = undefined;
    this.selection = undefined;
    this.last = undefined;
    if (!release || !previous || !state || state.status === 'unavailable') return;
    const ownsWork =
      previous.mutation ||
      state.status === 'ready' ||
      state.activeJob?.model === previous.settings.model ||
      (state.status === 'error' && state.installed);
    if (!ownsWork) return;
    this.releases.push({ settings: { ...previous.settings }, state, mutation: previous.mutation });
    // A failed cleanup remains queued. Retry/refresh will retry reconciliation
    // instead of pretending that an old in-flight mutation cannot still finish.
    void this.flushReleases(previous.settings.endpoint).catch(() => {});
  }
}
