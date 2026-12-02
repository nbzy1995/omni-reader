import type { NarrationAudio, WordTiming } from './types';
import { validPassageFallback, validateVerifiedPassage } from './verified-passage';

export interface ProviderSettings {
  endpoint: string;
  model: string;
  voice: string;
  apiKey?: string;
  instruction?: string;
}

export async function checkProvider(endpoint: string, signal?: AbortSignal) {
  const base = endpoint.trim().replace(/\/$/, '');
  const response = await fetch(`${base}/health`, { signal });
  if (!response.ok) throw new Error(`The local bridge returned ${response.status}.`);
  return response.json() as Promise<{ ok: boolean; service: string }>;
}

export interface WarmupResult {
  ok: boolean;
  ready: boolean;
  model: string;
  voice: string;
  primed: boolean;
  warmupSeconds: number;
}

const canceled = () => new DOMException('Cancelled', 'AbortError');
function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', aborted);
    const aborted = () => {
      cleanup();
      reject(canceled());
    };
    signal.addEventListener('abort', aborted, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}
function waitForRetry(milliseconds: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener('abort', aborted);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    const aborted = () => {
      clearTimeout(timer);
      cleanup();
      reject(canceled());
    };
    signal?.addEventListener('abort', aborted, { once: true });
  });
}
/** A canceled native graph keeps its single-instance lock until it completes.
 * Retry only that explicit busy response, never an account quota or rate limit.
 * No model or voice changes, concurrent retries, or unbounded server queue.
 */
async function postVoice(
  settings: ProviderSettings,
  operation: 'narrate' | 'warmup',
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const endpoint = settings.endpoint.trim().replace(/\/$/, '');
  const began = performance.now();
  for (let retries = 0; ; retries++) {
    signal?.throwIfAborted();
    const response = await fetch(`${endpoint}/v1/${operation}`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    });
    if (response.status !== 429 || endpoint !== '/api/voice' || settings.model !== 'kokoro')
      return response;
    const failure = (await response
      .clone()
      .json()
      .catch(() => ({}))) as { code?: unknown };
    if (failure.code !== 'VOICE_BUSY' || retries >= 15) return response;
    const seconds = Number(response.headers.get('Retry-After'));
    const delay =
      Number.isFinite(seconds) && seconds > 0 ? Math.min(2000, Math.max(250, seconds * 1000)) : 500;
    if (performance.now() - began + delay > 15000) return response;
    await waitForRetry(delay, signal);
  }
}

let selectedWarmup:
  { key: string; promise: Promise<WarmupResult>; signal?: AbortSignal } | undefined;
const providerKey = (settings: ProviderSettings) =>
  `${settings.endpoint}|${settings.model}|${settings.voice}`;

/** One selected hosted model may initialize while the reader remains usable.
 * No generated book audio is prepared or retained by this operation.
 */
export function prepareHostedVoice(
  settings: ProviderSettings,
  signal?: AbortSignal,
): Promise<WarmupResult> {
  signal?.throwIfAborted();
  const key = providerKey(settings);
  if (selectedWarmup?.key === key && !selectedWarmup.signal?.aborted)
    return awaitWithAbort(selectedWarmup.promise, signal);
  const promise = warmupProvider(settings, signal);
  const current = { key, promise, signal };
  selectedWarmup = current;
  void promise
    .finally(() => {
      if (selectedWarmup === current) selectedWarmup = undefined;
    })
    .catch(() => {});
  return promise;
}

export async function warmupProvider(
  settings: ProviderSettings,
  signal?: AbortSignal,
): Promise<WarmupResult> {
  const response = await postVoice(
    settings,
    'warmup',
    { model: settings.model, voice: settings.voice, prime: true },
    signal,
  );
  const body = (await response.json()) as Partial<WarmupResult> & { detail?: unknown };
  if (!response.ok || !body.ready)
    throw new Error(
      typeof body.detail === 'string'
        ? body.detail
        : 'The voice server could not prepare this model.',
    );
  return body as WarmupResult;
}

export async function synthesize(
  text: string,
  settings: ProviderSettings,
  signal?: AbortSignal,
): Promise<NarrationAudio> {
  const endpoint = settings.endpoint.trim().replace(/\/$/, '');
  if (!endpoint) throw new Error('Enter the local companion address in Runtime settings.');
  let response: Response;
  try {
    if (selectedWarmup?.key === providerKey(settings)) {
      // Avoid racing initialization with synthesis on the same single-thread
      // native instance. A failed warmup is reported by the narration request.
      await awaitWithAbort(
        selectedWarmup.promise.catch(() => {}),
        signal,
      );
      signal?.throwIfAborted();
    }
    response = await postVoice(
      settings,
      'narrate',
      {
        text,
        model: settings.model,
        voice: settings.voice,
        instruction: settings.instruction || '',
      },
      signal,
    );
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError'))
      throw error;
    throw new Error(
      endpoint.startsWith('/')
        ? 'Cannot reach the hosted voice. Try again.'
        : 'Cannot reach the local voice server. Start the Omni Reader bridge, allow this site in CADENCE_ALLOWED_ORIGINS, and allow local-network access if your browser asks. You can also run the reader on localhost.',
    );
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
    throw new Error(
      typeof body.detail === 'string'
        ? body.detail
        : `Speech generation failed (${response.status}).`,
    );
  }
  const raw = await response.json();
  if (!raw || typeof raw !== 'object')
    throw new Error('The voice server returned an invalid audio response.');
  const body = raw as Record<string, unknown>;
  if (
    typeof body.audioBase64 !== 'string' ||
    typeof body.duration !== 'number' ||
    !Number.isFinite(body.duration) ||
    body.duration <= 0
  )
    throw new Error('The voice server returned an invalid audio response.');
  if (body.sourceText !== undefined && body.sourceText !== text)
    throw new Error(
      'The voice server changed the source text. Playback was stopped to preserve the book.',
    );
  const bytes = Uint8Array.from(atob(body.audioBase64), (c) => c.charCodeAt(0));
  const rawTimings: unknown[] = Array.isArray(body.timings) ? body.timings : [];
  const timings: WordTiming[] = [];
  let lastTime = -1;
  let lastCharacter = -1;
  for (const rawItem of rawTimings) {
    if (!rawItem || typeof rawItem !== 'object')
      throw new Error('The voice server returned invalid word timing.');
    const item = rawItem as WordTiming;
    if (
      ![item.start, item.end, item.charStart, item.charEnd].every(Number.isFinite) ||
      !Number.isInteger(item.charStart) ||
      !Number.isInteger(item.charEnd) ||
      item.start < 0 ||
      item.end < item.start ||
      item.start < lastTime ||
      item.charStart < lastCharacter ||
      item.charStart < 0 ||
      item.charEnd > text.length ||
      item.charEnd <= item.charStart ||
      item.end > body.duration + 0.1
    ) {
      throw new Error(
        'The voice server returned invalid word timing. Playback was stopped rather than displaying misleading highlights.',
      );
    }
    lastTime = item.start;
    lastCharacter = item.charStart;
    timings.push(item);
  }
  if (
    body.timing === 'verified-passage' &&
    (body.sourceText !== text ||
      timings.length ||
      !validPassageFallback(body.passageFallback, text.length))
  )
    throw new Error('The voice server did not verify the complete source for passage playback.');
  const timing =
    body.timing === 'verified-passage'
      ? 'verified-passage'
      : timings.length && (body.timing === 'model' || body.timing === 'forced-alignment')
        ? body.timing
        : 'none';
  const result: NarrationAudio = {
    audio: new Blob([bytes], {
      type: typeof body.mimeType === 'string' ? body.mimeType : 'audio/wav',
    }),
    duration: body.duration,
    timings,
    timing,
    ...(validPassageFallback(body.passageFallback, text.length) && timing === 'verified-passage'
      ? { passageFallback: body.passageFallback }
      : {}),
    model: typeof body.model === 'string' ? body.model : settings.model,
    ...(typeof body.synthesisIdentity === 'string' && body.synthesisIdentity.trim()
      ? { synthesisIdentity: body.synthesisIdentity }
      : {}),
  };
  await validateVerifiedPassage(result, text);
  return result;
}
