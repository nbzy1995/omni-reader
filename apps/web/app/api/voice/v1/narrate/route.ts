import { GET as getVoices } from '../../../voices/route';
import type { WordTiming } from '../../../../../lib/reader/types';
import { nativeConfiguration, proxyNativeVoice } from '../../native';

// This route streams the provider response into one complete passage. The reader
// plays each passage while requesting its successor. No audio or book text is saved here.
// Provider schema: https://elevenlabs.io/docs/api-reference/text-to-speech/stream-with-timestamps
const SAMPLE_RATE = 24_000;
const MAX_TEXT_CHARACTERS = 3_000;
const MAX_BODY_BYTES = 24 * 1024;
const MAX_PCM_BYTES = SAMPLE_RATE * 2 * 120;
const MAX_STREAM_BYTES = 9 * 1024 * 1024;
const MAX_LINE_CHARACTERS = 2 * 1024 * 1024;
const TIMEOUT_MS = 55_000;
// The Sites Worker has a 128 MB memory ceiling. Keep room for the PCM, WAV,
// encoded response, and framework while two adjacent passages are in flight.
const MAX_ACTIVE_REQUESTS = 2;
let activeRequests = 0;

class VoiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'VoiceError';
  }
}

function reply(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

function validateOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (!origin || origin !== new URL(request.url).origin || (site && site !== 'same-origin')) {
    throw new VoiceError(
      403,
      'VOICE_ORIGIN',
      'Start hosted narration from this reader’s own page.',
    );
  }
}

async function readRequest(
  request: Request,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(request.headers.get('content-type') || '')) {
    throw new VoiceError(415, 'VOICE_CONTENT_TYPE', 'Send narration as a JSON request.');
  }
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
    throw new VoiceError(
      413,
      'VOICE_REQUEST_TOO_LARGE',
      'The narration request is too large. Use a shorter passage.',
    );
  }
  if (!request.body) throw new VoiceError(400, 'VOICE_REQUEST', 'The narration request is empty.');
  const reader = request.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES)
        throw new VoiceError(
          413,
          'VOICE_REQUEST_TOO_LARGE',
          'The narration request is too large. Use a shorter passage.',
        );
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch {
      throw new VoiceError(400, 'VOICE_REQUEST', 'The narration request contains invalid JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new VoiceError(400, 'VOICE_REQUEST', 'The narration request must be a JSON object.');
    return body as Record<string, unknown>;
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function validText(value: unknown, maximum: number, optional = false): value is string {
  return (
    typeof value === 'string' &&
    value.length <= maximum &&
    (optional || value.trim().length > 0) &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) &&
    new TextDecoder().decode(new TextEncoder().encode(value)) === value
  );
}

function decodeBase64(encoded: unknown): Uint8Array {
  if (
    typeof encoded !== 'string' ||
    encoded.length > MAX_LINE_CHARACTERS ||
    encoded.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)
  ) {
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_AUDIO',
      'The voice provider returned invalid audio data.',
    );
  }
  let decoded: string;
  try {
    decoded = atob(encoded);
  } catch {
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_AUDIO',
      'The voice provider returned invalid audio data.',
    );
  }
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

interface CharacterTiming {
  charStart: number;
  charEnd: number;
  start: number;
  end: number;
}

function wordTimings(text: string, characters: CharacterTiming[]): WordTiming[] {
  const result: WordTiming[] = [];
  const segmenter =
    typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'word' })
      : null;
  let characterIndex = 0;
  for (const match of text.matchAll(/\S+/gu)) {
    const token = match[0];
    const parts =
      segmenter && /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(token)
        ? Array.from(segmenter.segment(token)).filter((part) => part.isWordLike)
        : [{ segment: token, index: 0 }];
    for (const part of parts) {
      const charStart = match.index! + part.index;
      const charEnd = charStart + part.segment.length;
      while (characterIndex < characters.length && characters[characterIndex].charEnd <= charStart)
        characterIndex++;
      const first = characters[characterIndex];
      let endIndex = characterIndex;
      while (endIndex + 1 < characters.length && characters[endIndex + 1].charStart < charEnd)
        endIndex++;
      const last = characters[endIndex];
      if (!first || !last || first.charStart > charStart || last.charEnd < charEnd) {
        throw new VoiceError(
          502,
          'VOICE_PROVIDER_ALIGNMENT',
          'The voice provider did not align every source word.',
        );
      }
      result.push({ start: first.start, end: last.end, charStart, charEnd });
    }
  }
  return result;
}

function wavFromPcm(chunks: Uint8Array[], byteLength: number): Uint8Array {
  if (!byteLength || byteLength % 2 !== 0)
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_AUDIO',
      'The voice provider returned an empty or incomplete PCM recording.',
    );
  const wav = new Uint8Array(44 + byteLength);
  const view = new DataView(wav.buffer);
  function tag(offset: number, text: string) {
    for (let i = 0; i < text.length; i++) wav[offset + i] = text.charCodeAt(i);
  }
  tag(0, 'RIFF');
  view.setUint32(4, 36 + byteLength, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, byteLength, true);
  let offset = 44;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return wav;
}

function encodeBase64(bytes: Uint8Array): string {
  // Bounded slices avoid the argument limit of String.fromCharCode(...wholeWav).
  const pieces: string[] = [];
  for (let i = 0; i < bytes.length; i += 24_576)
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24_576))));
  return pieces.join('');
}

async function assemblePassage(response: Response, sourceText: string, signal: AbortSignal) {
  if (!response.body)
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_AUDIO',
      'The voice provider returned no audio stream.',
    );
  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_STREAM_BYTES)
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_LIMIT',
      'The voice provider returned an unexpectedly large passage.',
    );
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const pcmChunks: Uint8Array[] = [];
  const characters: CharacterTiming[] = [];
  let totalBytes = 0;
  let pcmBytes = 0;
  let buffer = '';
  let sourceOffset = 0;
  let lineCount = 0;
  let lastStart = -1;
  let lastEnd = -1;
  let hasAlignment = false;

  function consumeLine(line: string): void {
    if (!line.trim()) return;
    if (++lineCount > 4096 || line.length > MAX_LINE_CHARACTERS)
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_LIMIT',
        'The voice provider returned an unexpectedly large passage.',
      );
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_STREAM',
        'The voice provider returned an invalid timestamp stream.',
      );
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_STREAM',
        'The voice provider returned an invalid timestamp stream.',
      );
    const body = raw as Record<string, unknown>;
    const pcm = decodeBase64(body.audio_base64);
    pcmBytes += pcm.byteLength;
    if (pcmBytes > MAX_PCM_BYTES)
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_LIMIT',
        'The generated passage exceeded two minutes. Use a shorter passage.',
      );
    if (pcm.byteLength) pcmChunks.push(pcm);
    if (body.alignment === null || body.alignment === undefined) return;
    if (typeof body.alignment !== 'object' || Array.isArray(body.alignment))
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_ALIGNMENT',
        'The voice provider returned invalid character alignment.',
      );
    const alignment = body.alignment as Record<string, unknown>;
    const letters = alignment.characters;
    const starts = alignment.character_start_times_seconds;
    const ends = alignment.character_end_times_seconds;
    if (
      !Array.isArray(letters) ||
      !Array.isArray(starts) ||
      !Array.isArray(ends) ||
      letters.length !== starts.length ||
      letters.length !== ends.length
    ) {
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_ALIGNMENT',
        'The voice provider returned invalid character alignment.',
      );
    }
    for (let i = 0; i < letters.length; i++) {
      const letter: unknown = letters[i];
      const start: unknown = starts[i];
      const end: unknown = ends[i];
      if (
        typeof letter !== 'string' ||
        !letter.length ||
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        end < start ||
        start < lastStart ||
        end < lastEnd
      ) {
        throw new VoiceError(
          502,
          'VOICE_PROVIDER_ALIGNMENT',
          'The voice provider returned inconsistent character timestamps.',
        );
      }
      // Only original alignment is accepted. Never substitute normalized text or
      // guess timestamp offsets when a provider's streaming clock resets.
      if (sourceText.slice(sourceOffset, sourceOffset + letter.length) !== letter) {
        throw new VoiceError(
          502,
          'VOICE_SOURCE_MISMATCH',
          'The voice provider changed or omitted source characters. Playback was stopped to preserve the book text.',
        );
      }
      characters.push({
        charStart: sourceOffset,
        charEnd: sourceOffset + letter.length,
        start,
        end,
      });
      sourceOffset += letter.length;
      lastStart = start;
      lastEnd = end;
      hasAlignment = true;
    }
  }

  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_STREAM_BYTES)
        throw new VoiceError(
          502,
          'VOICE_PROVIDER_LIMIT',
          'The voice provider returned an unexpectedly large passage.',
        );
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      if (buffer.length > MAX_LINE_CHARACTERS)
        throw new VoiceError(
          502,
          'VOICE_PROVIDER_LIMIT',
          'The voice provider returned an unexpectedly large passage.',
        );
    }
    buffer += decoder.decode();
    consumeLine(buffer);
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const wav = wavFromPcm(pcmChunks, pcmBytes);
  const duration = pcmBytes / (SAMPLE_RATE * 2);
  if (
    hasAlignment &&
    (sourceOffset !== sourceText.length || lastEnd > duration + 1 / SAMPLE_RATE)
  ) {
    throw new VoiceError(
      502,
      'VOICE_PROVIDER_ALIGNMENT',
      'The voice provider’s character timing does not cover the exact recording and source text.',
    );
  }
  // Audio without original alignment is honestly untimed; the reader must not
  // approximate word highlights from duration or from normalized_alignment.
  const timings = hasAlignment ? wordTimings(sourceText, characters) : [];
  return {
    audioBase64: encodeBase64(wav),
    mimeType: 'audio/wav',
    duration,
    timings,
    timing: timings.length ? 'model' : 'none',
    sourceText,
  };
}

export async function POST(request: Request): Promise<Response> {
  if (nativeConfiguration()) return proxyNativeVoice(request, 'narrate');
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, TIMEOUT_MS);
  const abort = () => controller.abort();
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  let counted = false;
  try {
    validateOrigin(request);
    const { hosted } = (await (await getVoices()).json()) as {
      hosted: { available: boolean; models: { id: string }[]; voices: { id: string }[] };
    };
    const key = process.env.ELEVENLABS_API_KEY?.trim();
    if (!hosted.available || !key)
      throw new VoiceError(
        503,
        'VOICE_NOT_CONFIGURED',
        'Hosted voice is not configured. The site owner must add a server-side ELEVENLABS_API_KEY and a valid voice configuration.',
      );
    if (activeRequests >= MAX_ACTIVE_REQUESTS)
      throw new VoiceError(
        429,
        'VOICE_BUSY',
        'The hosted voice is handling several passages. Wait a moment and try again.',
      );
    activeRequests++;
    counted = true;
    const body = await readRequest(request, controller.signal);
    if (!validText(body.text, MAX_TEXT_CHARACTERS))
      throw new VoiceError(
        422,
        'VOICE_TEXT',
        'Choose a non-empty passage of at most 3,000 characters with valid text.',
      );
    if (typeof body.model !== 'string' || !hosted.models.some((model) => model.id === body.model))
      throw new VoiceError(422, 'VOICE_MODEL', 'Choose an available hosted speech model.');
    if (typeof body.voice !== 'string' || !hosted.voices.some((voice) => voice.id === body.voice))
      throw new VoiceError(
        422,
        'VOICE_SELECTION',
        'Choose the hosted voice configured for this reader.',
      );
    if (
      body.instruction !== undefined &&
      (typeof body.instruction !== 'string' || body.instruction.trim())
    )
      throw new VoiceError(
        422,
        'VOICE_INSTRUCTION',
        'This hosted model does not accept a voice instruction. Clear the instruction or choose a model that supports it.',
      );
    for (const field of ['previousText', 'nextText']) {
      if (body[field] !== undefined && !validText(body[field], 1000, true))
        throw new VoiceError(
          422,
          'VOICE_CONTEXT',
          'Passage context must contain at most 1,000 characters of valid text.',
        );
    }
    controller.signal.throwIfAborted();
    const upstream = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${body.voice}/stream/with-timestamps?output_format=pcm_24000`,
      {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'xi-api-key': key,
        },
        body: JSON.stringify({
          text: body.text,
          model_id: body.model,
          ...(body.previousText !== undefined ? { previous_text: body.previousText } : {}),
          ...(body.nextText !== undefined ? { next_text: body.nextText } : {}),
        }),
      },
    );
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => {});
      if (upstream.status === 401 || upstream.status === 403)
        throw new VoiceError(
          503,
          'VOICE_PROVIDER_AUTH',
          'The hosted voice account could not authorize generation. The site owner needs to check its API key and voice access.',
        );
      if (upstream.status === 429)
        throw new VoiceError(
          429,
          'VOICE_PROVIDER_LIMIT',
          'The hosted voice account has reached its rate or usage limit. Try again later.',
        );
      throw new VoiceError(
        502,
        'VOICE_PROVIDER_ERROR',
        'The hosted voice provider could not generate this passage. Try a shorter passage or another model.',
      );
    }
    return reply({
      ...(await assemblePassage(upstream, body.text, controller.signal)),
      model: body.model,
    });
  } catch (error) {
    if (controller.signal.aborted)
      return reply(
        {
          code: timedOut ? 'VOICE_TIMEOUT' : 'VOICE_ABORTED',
          detail: timedOut
            ? 'The hosted voice took too long to generate this passage. Try again with a shorter passage.'
            : 'Narration generation was cancelled.',
        },
        timedOut ? 504 : 499,
      );
    if (error instanceof VoiceError)
      return reply({ code: error.code, detail: error.message }, error.status);
    // Never reflect upstream errors, request text, or credentials into a response/log.
    return reply(
      {
        code: 'VOICE_PROVIDER_UNAVAILABLE',
        detail: 'The server could not finish the hosted voice request. Please try again.',
      },
      502,
    );
  } finally {
    if (counted) activeRequests--;
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', abort);
  }
}
