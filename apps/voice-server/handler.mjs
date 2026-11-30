import { createHash, timingSafeEqual } from 'node:crypto';
import { createVoiceEngine, MODEL_ID, VOICES, VoiceError, validateSpeechInput } from './engine.mjs';

const MAX_REQUEST_BYTES = 16_384;
const MAX_RESPONSE_BYTES = 4_000_000;
const REQUEST_DEADLINE_MS = 55_000;
const digest = (value) => createHash('sha256').update(value).digest();

export function createHandler({
  engine = createVoiceEngine(),
  environment = process.env,
  deadlineMs = REQUEST_DEADLINE_MS,
  logger = console,
} = {}) {
  let active = false;
  function configured() {
    return (
      typeof environment.CADENCE_TTS_TOKEN === 'string' &&
      environment.CADENCE_TTS_TOKEN.length >= 32
    );
  }
  function response(body, status = 200, cors = {}) {
    return Response.json(body, {
      status,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors },
    });
  }
  function originHeaders(request) {
    const origin = request.headers.get('origin');
    if (!origin) return {};
    const allowed = (environment.CADENCE_ALLOWED_ORIGINS || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (!allowed.includes(origin) || origin === 'null')
      throw new VoiceError(
        403,
        'ORIGIN_DENIED',
        'This origin is not allowed to use the voice server.',
      );
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new VoiceError(403, 'ORIGIN_DENIED', 'Invalid request origin.');
    }
    if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol))
      throw new VoiceError(403, 'ORIGIN_DENIED', 'Invalid request origin.');
    return {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    };
  }
  function authorize(request) {
    if (!configured())
      throw new VoiceError(
        503,
        'NOT_CONFIGURED',
        'The hosted voice server needs CADENCE_TTS_TOKEN configured.',
      );
    const value = request.headers.get('authorization') || '';
    if (
      value.length > 1024 ||
      !timingSafeEqual(digest(value), digest(`Bearer ${environment.CADENCE_TTS_TOKEN}`))
    )
      throw new VoiceError(401, 'UNAUTHORIZED', 'A valid voice server bearer token is required.');
  }
  async function readJson(request, signal = request.signal) {
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || ''))
      throw new VoiceError(415, 'CONTENT_TYPE', 'Use Content-Type: application/json.');
    const length = request.headers.get('content-length');
    if (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_REQUEST_BYTES))
      throw new VoiceError(413, 'REQUEST_LIMIT', 'The request body exceeds 16 KiB.');
    if (!request.body) throw new VoiceError(400, 'INVALID_JSON', 'The request body is missing.');
    const reader = request.body.getReader();
    const chunks = [];
    let bytes = 0;
    const cancelRead = () => {
      void reader.cancel(signal.reason).catch(() => {});
    };
    signal.addEventListener('abort', cancelRead, { once: true });
    try {
      while (true) {
        signal.throwIfAborted();
        const item = await reader.read();
        signal.throwIfAborted();
        if (item.done) break;
        bytes += item.value.byteLength;
        if (bytes > MAX_REQUEST_BYTES) {
          await reader.cancel();
          throw new VoiceError(413, 'REQUEST_LIMIT', 'The request body exceeds 16 KiB.');
        }
        chunks.push(item.value);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof VoiceError || error?.name === 'AbortError') throw error;
      throw new VoiceError(400, 'INVALID_JSON', 'Send valid UTF-8 JSON.');
    } finally {
      signal.removeEventListener('abort', cancelRead);
      reader.releaseLock();
    }
  }
  async function waitBounded(operation, signal, timeoutAbort) {
    let timer;
    let listener;
    const stopped = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new VoiceError(
          504,
          'TIMEOUT',
          'Speech generation exceeded the deadline. Try a shorter passage.',
        );
        timeoutAbort.abort(error);
        reject(error);
      }, deadlineMs);
      timer.unref?.();
      listener = () => reject(signal.reason || new DOMException('Canceled', 'AbortError'));
      signal.addEventListener('abort', listener, { once: true });
      if (signal.aborted) listener();
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', listener);
    }
  }
  return async function handle(request) {
    let cors = {};
    try {
      cors = originHeaders(request);
      const pathname = new URL(request.url).pathname.replace(/\/$/, '') || '/';
      const known = ['/health', '/v1/voices', '/v1/narrate', '/v1/warmup'].includes(pathname);
      if (!known) return response({ detail: 'Endpoint not found.', code: 'NOT_FOUND' }, 404, cors);
      if (request.method === 'OPTIONS')
        return new Response(null, {
          status: 204,
          headers: { 'Cache-Control': 'no-store', ...cors },
        });
      if (pathname === '/health' && request.method === 'GET') {
        return response(
          {
            ok: configured(),
            service: 'Cadence native voice',
            model: MODEL_ID,
            ready: engine.state().loaded,
            configured: configured(),
          },
          configured() ? 200 : 503,
          cors,
        );
      }
      if (pathname === '/v1/voices' && request.method === 'GET') {
        return response(
          {
            available: configured(),
            models: [{ id: MODEL_ID, label: 'Kokoro 82M · hosted CPU' }],
            voices: Object.entries(VOICES).map(([id, label]) => ({ id, label })),
          },
          200,
          cors,
        );
      }
      if (request.method !== 'POST' || !['/v1/narrate', '/v1/warmup'].includes(pathname))
        return response({ detail: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' }, 405, {
          ...cors,
          Allow:
            pathname.startsWith('/v1/n') || pathname.startsWith('/v1/w')
              ? 'POST, OPTIONS'
              : 'GET, OPTIONS',
        });
      authorize(request);
      if (active)
        return response(
          {
            detail: 'The voice instance is generating another passage. Retry shortly.',
            code: 'VOICE_BUSY',
          },
          429,
          { ...cors, 'Retry-After': '1' },
        );
      // Lock before reading the body as well: one bounded synthesis request per
      // process. A timed-out native run retains this lock until it really ends.
      active = true;
      const timeoutAbort = new AbortController();
      const operationSignal = AbortSignal.any([request.signal, timeoutAbort.signal]);
      const operation = (async () => {
        const input = await readJson(request, operationSignal);
        const validated = validateSpeechInput(input, { warmup: pathname === '/v1/warmup' });
        operationSignal.throwIfAborted();
        return pathname === '/v1/warmup'
          ? engine.warmup(validated.voice, operationSignal)
          : engine.generate(validated, operationSignal);
      })().finally(() => {
        active = false;
      });
      const result = await waitBounded(operation, request.signal, timeoutAbort);
      const body = JSON.stringify(result);
      if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES)
        throw new VoiceError(
          422,
          'RESPONSE_LIMIT',
          'The generated response is too large. Use a shorter passage.',
        );
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          ...cors,
        },
      });
    } catch (error) {
      if (error?.name === 'AbortError')
        return response({ detail: 'The request was canceled.', code: 'CANCELED' }, 499, cors);
      if (error instanceof VoiceError)
        return response({ detail: error.message, code: error.code }, error.status, cors);
      if (error?.code === 'PHONEME_ALIGNMENT' || error?.code === 'PHONEME_LIMIT')
        return response({ detail: error.message, code: error.code }, 422, cors);
      // Never log the request body, source passage, token, or raw model response.
      logger.error('Cadence native voice failed', {
        code: 'INFERENCE_FAILED',
        name: error?.name || 'Error',
      });
      return response(
        {
          detail:
            'The voice model could not generate this passage. Try a shorter passage or another voice.',
          code: 'INFERENCE_FAILED',
        },
        500,
        cors,
      );
    }
  };
}

export const handle = createHandler();
