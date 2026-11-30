/** Fixed server-to-server Kokoro bridge. No credential or configured URL leaves this module. */
export const NATIVE_VOICES = [
  { id: 'af_heart', label: 'Heart · American English' },
  { id: 'af_bella', label: 'Bella · American English' },
  { id: 'af_nicole', label: 'Nicole · American English' },
  { id: 'am_adam', label: 'Adam · American English' },
  { id: 'am_michael', label: 'Michael · American English' },
  { id: 'bf_emma', label: 'Emma · British English' },
  { id: 'bm_george', label: 'George · British English' },
];

interface NativeConfiguration {
  available: boolean;
  baseUrl: string;
  token: string;
}
export function nativeConfiguration(): NativeConfiguration | null {
  const configuredUrl = process.env.CADENCE_HOSTED_TTS_URL?.trim();
  const token = process.env.CADENCE_HOSTED_TTS_TOKEN?.trim();
  // An explicitly started native configuration must not select another engine.
  if (configuredUrl === undefined && token === undefined) return null;
  if (!configuredUrl || !token) return { available: false, baseUrl: '', token: '' };
  try {
    const url = new URL(configuredUrl);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      token.length < 32 ||
      token.length > 512
    )
      return { available: false, baseUrl: '', token: '' };
    return { available: true, baseUrl: url.toString().replace(/\/$/, ''), token };
  } catch {
    return { available: false, baseUrl: '', token: '' };
  }
}

export function nativeCatalog(config: NativeConfiguration) {
  return {
    available: config.available,
    provider: 'Cadence native voice',
    supportsWarmup: true,
    models: [{ id: 'kokoro', label: 'Kokoro · Q8' }],
    voices: NATIVE_VOICES,
  };
}

const MAX_REQUEST = 16_384;
const MAX_RESPONSE = 4_000_000;
const MAX_TEXT = 1_200;
const SAMPLE_RATE = 24_000;
let activeRequests = 0;
class NativeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
function reply(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(status === 429 ? { 'Retry-After': '1' } : {}),
    },
  });
}
function validateOrigin(request: Request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (!origin || origin !== new URL(request.url).origin || (site && site !== 'same-origin'))
    throw new NativeError(
      403,
      'VOICE_ORIGIN',
      'Start hosted narration from this reader’s own page.',
    );
}
async function boundedJson(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
  signal: AbortSignal,
  request = false,
): Promise<Record<string, unknown>> {
  if (!body)
    throw new NativeError(
      request ? 400 : 502,
      'VOICE_JSON',
      'The voice request or response is empty.',
    );
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit)
        throw new NativeError(
          request ? 413 : 502,
          'VOICE_SIZE_LIMIT',
          'The voice passage exceeds the supported request or response size.',
        );
      chunks.push(item.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    let result: unknown;
    try {
      result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new NativeError(
        request ? 400 : 502,
        'VOICE_JSON',
        'The voice request or response contains invalid JSON.',
      );
    }
    if (!result || typeof result !== 'object' || Array.isArray(result))
      throw new NativeError(
        request ? 400 : 502,
        'VOICE_JSON',
        'The voice request or response must be a JSON object.',
      );
    return result as Record<string, unknown>;
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function validateInput(body: Record<string, unknown>, kind: 'narrate' | 'warmup') {
  if (body.model !== 'kokoro')
    throw new NativeError(422, 'VOICE_MODEL', 'Choose the configured Kokoro model.');
  if (typeof body.voice !== 'string' || !NATIVE_VOICES.some((voice) => voice.id === body.voice))
    throw new NativeError(422, 'VOICE_SELECTION', 'Choose an available Kokoro voice.');
  if (body.instruction !== undefined && body.instruction !== '')
    throw new NativeError(
      422,
      'VOICE_INSTRUCTION',
      'Kokoro does not support instruction prompts. Clear the instruction to continue.',
    );
  if (kind === 'warmup') return { model: 'kokoro', voice: body.voice, prime: true };
  if (
    typeof body.text !== 'string' ||
    !body.text.trim() ||
    body.text.length > MAX_TEXT ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(body.text) ||
    new TextDecoder().decode(new TextEncoder().encode(body.text)) !== body.text
  )
    throw new NativeError(
      422,
      'VOICE_TEXT',
      'Choose a non-empty passage of at most 1,200 characters with valid Unicode text.',
    );
  return { text: body.text, model: 'kokoro', voice: body.voice, instruction: '' };
}
function validateAudio(body: Record<string, unknown>, source: string) {
  if (body.sourceText !== source || body.model !== 'kokoro')
    throw new NativeError(
      502,
      'VOICE_SOURCE_MISMATCH',
      'The hosted voice response does not match the exact source passage and selected model.',
    );
  if (
    body.mimeType !== 'audio/wav' ||
    typeof body.audioBase64 !== 'string' ||
    body.audioBase64.length > 3_300_000 ||
    body.audioBase64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(body.audioBase64)
  )
    throw new NativeError(502, 'VOICE_AUDIO', 'The hosted voice returned invalid audio.');
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(body.audioBase64), (char) => char.charCodeAt(0));
  } catch {
    throw new NativeError(502, 'VOICE_AUDIO', 'The hosted voice returned invalid audio.');
  }
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  const view = new DataView(bytes.buffer);
  if (
    bytes.length < 46 ||
    tag(0) !== 'RIFF' ||
    tag(8) !== 'WAVE' ||
    tag(12) !== 'fmt ' ||
    tag(36) !== 'data' ||
    view.getUint32(4, true) !== bytes.length - 8 ||
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(22, true) !== 1 ||
    view.getUint32(24, true) !== SAMPLE_RATE ||
    view.getUint32(28, true) !== SAMPLE_RATE * 2 ||
    view.getUint16(32, true) !== 2 ||
    view.getUint16(34, true) !== 16 ||
    view.getUint32(40, true) !== bytes.length - 44 ||
    (bytes.length - 44) % 2 !== 0
  )
    throw new NativeError(
      502,
      'VOICE_AUDIO',
      'The hosted voice returned an invalid PCM WAV recording.',
    );
  const duration = (bytes.length - 44) / (SAMPLE_RATE * 2);
  if (
    typeof body.duration !== 'number' ||
    !Number.isFinite(body.duration) ||
    duration <= 0 ||
    duration > 50 ||
    Math.abs(body.duration - duration) > 1 / SAMPLE_RATE
  )
    throw new NativeError(
      502,
      'VOICE_DURATION',
      'The hosted voice duration does not match the recording.',
    );
  if (
    body.timing !== 'model' ||
    !Array.isArray(body.timings) ||
    !body.timings.length ||
    body.timings.length > source.length
  )
    throw new NativeError(
      502,
      'VOICE_ALIGNMENT',
      'The hosted voice returned no validated model word timing.',
    );
  let lastStart = -1;
  let lastEnd = -1;
  let lastCharacterEnd = 0;
  const boundary = (index: number) =>
    index === 0 ||
    index === source.length ||
    !(
      source.charCodeAt(index) >= 0xdc00 &&
      source.charCodeAt(index) <= 0xdfff &&
      source.charCodeAt(index - 1) >= 0xd800 &&
      source.charCodeAt(index - 1) <= 0xdbff
    );
  const timings = body.timings.map((raw) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new NativeError(
        502,
        'VOICE_ALIGNMENT',
        'The hosted voice returned invalid word timing.',
      );
    const { start, end, charStart, charEnd } = raw as Record<string, unknown>;
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      typeof charStart !== 'number' ||
      typeof charEnd !== 'number' ||
      ![start, end, charStart, charEnd].every(Number.isFinite) ||
      !Number.isInteger(charStart) ||
      !Number.isInteger(charEnd) ||
      start < 0 ||
      end < start ||
      start < lastStart ||
      end < lastEnd ||
      end > duration + 1 / SAMPLE_RATE ||
      charStart < lastCharacterEnd ||
      charEnd <= charStart ||
      charEnd > source.length ||
      !boundary(charStart) ||
      !boundary(charEnd)
    )
      throw new NativeError(
        502,
        'VOICE_ALIGNMENT',
        'The hosted voice returned inconsistent word timing.',
      );
    // Every original letter/number must belong to a real supplied timing span.
    // Whitespace and punctuation may remain untimed; never fill missing spans.
    if (/[\p{L}\p{N}]/u.test(source.slice(lastCharacterEnd, charStart)))
      throw new NativeError(
        502,
        'VOICE_ALIGNMENT',
        'The hosted voice timing omitted source letters or numbers.',
      );
    lastStart = start;
    lastEnd = end;
    lastCharacterEnd = charEnd;
    return { start, end, charStart, charEnd };
  });
  if (/[\p{L}\p{N}]/u.test(source.slice(lastCharacterEnd)))
    throw new NativeError(
      502,
      'VOICE_ALIGNMENT',
      'The hosted voice timing omitted source letters or numbers.',
    );
  return {
    sourceText: source,
    audioBase64: body.audioBase64,
    mimeType: 'audio/wav',
    duration,
    timings,
    timing: 'model',
    model: 'kokoro',
  };
}

export async function proxyNativeVoice(
  request: Request,
  kind: 'narrate' | 'warmup',
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let counted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 55_000);
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  try {
    validateOrigin(request);
    controller.signal.throwIfAborted();
    const config = nativeConfiguration();
    if (!config?.available)
      throw new NativeError(
        503,
        'VOICE_NOT_CONFIGURED',
        'Hosted Kokoro is not configured correctly on the server.',
      );
    if (activeRequests >= 2)
      throw new NativeError(
        429,
        'VOICE_BUSY',
        'The hosted voice is handling other passages. Retry shortly.',
      );
    activeRequests++;
    counted = true;
    if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') || ''))
      throw new NativeError(415, 'VOICE_CONTENT_TYPE', 'Send narration as a JSON request.');
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_REQUEST))
      throw new NativeError(413, 'VOICE_SIZE_LIMIT', 'The voice request is too large.');
    const input = validateInput(
      await boundedJson(request.body, MAX_REQUEST, controller.signal, true),
      kind,
    );
    controller.signal.throwIfAborted();
    const upstream = await fetch(`${config.baseUrl}/v1/${kind}`, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.token}` },
      body: JSON.stringify(input),
    });
    const upstreamLength = Number(upstream.headers.get('content-length') || 0);
    if (upstreamLength > MAX_RESPONSE)
      throw new NativeError(502, 'VOICE_SIZE_LIMIT', 'The hosted voice response is too large.');
    const data = await boundedJson(
      upstream.body,
      upstream.ok ? MAX_RESPONSE : MAX_REQUEST,
      controller.signal,
    );
    if (!upstream.ok) {
      if (upstream.status === 429)
        throw new NativeError(
          429,
          'VOICE_BUSY',
          'The hosted voice is finishing another passage. Retry shortly.',
        );
      if (data.code === 'PHONEME_LIMIT')
        throw new NativeError(
          422,
          'PHONEME_LIMIT',
          'This model accepts at most 510 phonemes per passage. Try a shorter passage.',
        );
      if (data.code === 'PHONEME_ALIGNMENT')
        throw new NativeError(
          422,
          'PHONEME_ALIGNMENT',
          'Kokoro could not map this passage to exact source words. Try a shorter phrase or another voice.',
        );
      if (upstream.status === 401 || upstream.status === 403 || upstream.status === 503)
        throw new NativeError(
          503,
          'VOICE_BACKEND_UNAVAILABLE',
          'The hosted voice backend is unavailable or its server credentials need attention.',
        );
      throw new NativeError(
        upstream.status === 504 ? 504 : 502,
        'VOICE_BACKEND',
        'The hosted voice could not generate this passage. Try a shorter passage.',
      );
    }
    if (kind === 'warmup') {
      if (
        data.ok !== true ||
        data.ready !== true ||
        data.model !== 'kokoro' ||
        data.voice !== input.voice ||
        data.primed !== true ||
        typeof data.warmupSeconds !== 'number' ||
        !Number.isFinite(data.warmupSeconds) ||
        data.warmupSeconds < 0
      )
        throw new NativeError(
          502,
          'VOICE_WARMUP',
          'The hosted voice did not confirm that the selected model and voice are ready.',
        );
      return reply({
        ok: true,
        ready: true,
        model: 'kokoro',
        voice: input.voice,
        primed: true,
        warmupSeconds: data.warmupSeconds,
      });
    }
    return reply(validateAudio(data, input.text!));
  } catch (error) {
    if (controller.signal.aborted)
      return reply(
        {
          code: timedOut ? 'VOICE_TIMEOUT' : 'VOICE_CANCELED',
          detail: timedOut
            ? 'Hosted speech exceeded the deadline. Try a shorter passage.'
            : 'Speech generation was canceled.',
        },
        timedOut ? 504 : 499,
      );
    if (error instanceof NativeError)
      return reply({ code: error.code, detail: error.message }, error.status);
    return reply(
      {
        code: 'VOICE_BACKEND',
        detail: 'The hosted voice backend could not be reached. Try again shortly.',
      },
      502,
    );
  } finally {
    clearTimeout(timer);
    request.signal.removeEventListener('abort', abort);
    if (counted) activeRequests--;
  }
}

export async function nativeHealth(request?: Request): Promise<Response> {
  const config = nativeConfiguration();
  if (!config?.available)
    return reply(
      {
        ok: false,
        available: false,
        provider: 'native',
        service: 'Cadence hosted Kokoro',
        detail: 'Hosted Kokoro is not configured correctly on the server.',
      },
      503,
    );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  const abort = () => controller.abort();
  request?.signal.addEventListener('abort', abort, { once: true });
  if (request?.signal.aborted) abort();
  try {
    controller.signal.throwIfAborted();
    const upstream = await fetch(`${config.baseUrl}/health`, {
      redirect: 'error',
      signal: controller.signal,
      headers: { Authorization: `Bearer ${config.token}` },
    });
    const data = await boundedJson(upstream.body, MAX_REQUEST, controller.signal);
    const ok = upstream.ok && data.ok === true;
    return reply(
      {
        ok,
        available: ok,
        provider: 'native',
        service: 'Cadence hosted Kokoro',
        model: 'kokoro',
        ready: ok && data.ready === true,
        ...(ok ? {} : { detail: 'The hosted Kokoro backend is not ready.' }),
      },
      ok ? 200 : 503,
    );
  } catch {
    return reply(
      {
        ok: false,
        available: false,
        provider: 'native',
        service: 'Cadence hosted Kokoro',
        detail: 'The hosted Kokoro backend could not be reached.',
      },
      503,
    );
  } finally {
    clearTimeout(timer);
    request?.signal.removeEventListener('abort', abort);
  }
}
