import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  preparePhonemes,
  timingsFromDurations,
  decoderDurationFrames,
} from './generated/frontend.mjs';

// This assignment deliberately precedes the dynamic native-runtime import.
// ONNX Runtime's documented process-lifetime non-Windows opt-out:
// https://github.com/microsoft/onnxruntime/blob/main/docs/Privacy.md
process.env.ORT_DISABLE_TELEMETRY = '1';

export const MODEL_ID = 'kokoro';
export const SAMPLE_RATE = 24_000;
export const MAX_SOURCE_CHARS = 1_200;
export const MAX_AUDIO_SECONDS = 50;
export const VOICES = Object.freeze({
  af_heart: 'Heart · American English',
  af_bella: 'Bella · American English',
  af_nicole: 'Nicole · American English',
  am_adam: 'Adam · American English',
  am_michael: 'Michael · American English',
  bf_emma: 'Emma · British English',
  bm_george: 'George · British English',
});

export class VoiceError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'VoiceError';
    this.status = status;
    this.code = code;
  }
}

export function validateSpeechInput(input, { warmup = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new VoiceError(400, 'INVALID_INPUT', 'Send a JSON object.');
  if (input.model !== MODEL_ID)
    throw new VoiceError(400, 'UNSUPPORTED_MODEL', 'This server provides the kokoro model.');
  if (typeof input.voice !== 'string' || !Object.hasOwn(VOICES, input.voice))
    throw new VoiceError(
      400,
      'UNSUPPORTED_VOICE',
      'Choose one of the voices returned by /v1/voices.',
    );
  if (input.instruction !== undefined && input.instruction !== '')
    throw new VoiceError(
      400,
      'UNSUPPORTED_INSTRUCTION',
      'Kokoro does not support instruction prompts.',
    );
  if (warmup) return { model: MODEL_ID, voice: input.voice };
  if (typeof input.text !== 'string' || !input.text.trim())
    throw new VoiceError(400, 'EMPTY_TEXT', 'Provide a non-empty source passage.');
  if (input.text.length > MAX_SOURCE_CHARS)
    throw new VoiceError(
      413,
      'PASSAGE_LIMIT',
      `Use a passage of at most ${MAX_SOURCE_CHARS} UTF-16 characters.`,
    );
  if (
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(input.text) ||
    !input.text.isWellFormed()
  )
    throw new VoiceError(
      400,
      'INVALID_TEXT',
      'Source text contains invalid control characters or incomplete Unicode.',
    );
  return { text: input.text, model: MODEL_ID, voice: input.voice };
}

export function pcmToWav(pcm) {
  if (
    !(pcm instanceof Float32Array) ||
    pcm.length === 0 ||
    pcm.length > SAMPLE_RATE * MAX_AUDIO_SECONDS
  )
    throw new VoiceError(
      422,
      'AUDIO_LIMIT',
      `The model output must contain between one sample and ${MAX_AUDIO_SECONDS} seconds of audio. Use a shorter passage.`,
    );
  const bytes = Buffer.allocUnsafe(44 + pcm.length * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(SAMPLE_RATE, 24);
  bytes.writeUInt32LE(SAMPLE_RATE * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) {
    if (!Number.isFinite(pcm[i]))
      throw new VoiceError(502, 'INVALID_AUDIO', 'The model returned a non-finite audio sample.');
    const sample = Math.max(-1, Math.min(1, pcm[i]));
    bytes.writeInt16LE(Math.round(sample * (sample < 0 ? 32768 : 32767)), 44 + i * 2);
  }
  return bytes;
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const defaultAssets = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets');

export function createVoiceEngine({ assetsDirectory = defaultAssets, threads = 1 } = {}) {
  if (!Number.isInteger(threads) || threads < 1 || threads > 4)
    throw new Error('Native ORT threads must be between 1 and 4.');
  let loadPromise;
  let session;
  let ort;
  let manifest;
  let vocab;
  const packs = new Map();
  let occupied = false;
  async function readAsset(asset) {
    if (!asset || path.basename(asset.file) !== asset.file)
      throw new Error('Invalid bundled asset manifest.');
    const data = await fs.readFile(path.join(assetsDirectory, asset.file));
    if (data.length !== asset.bytes || hash(data) !== asset.sha256)
      throw new Error(`Bundled asset integrity failure: ${asset.file}`);
    return data;
  }
  async function load() {
    if (!loadPromise)
      loadPromise = (async () => {
        ort = await import('onnxruntime-node');
        ort.env.logLevel = 'error';
        manifest = JSON.parse(
          await fs.readFile(path.join(assetsDirectory, 'manifest.json'), 'utf8'),
        );
        if (manifest.model.id !== MODEL_ID || manifest.sampleRate !== SAMPLE_RATE)
          throw new Error('Unexpected bundled model.');
        vocab = JSON.parse((await readAsset(manifest.tokenizer)).toString('utf8')).model.vocab;
        const parts = [];
        for (const asset of manifest.model.parts) parts.push(await readAsset(asset));
        const model = Buffer.concat(parts);
        if (model.length !== manifest.model.bytes || hash(model) !== manifest.model.sha256)
          throw new Error('Bundled model integrity failure.');
        session = await ort.InferenceSession.create(model, {
          executionProviders: ['cpu'],
          graphOptimizationLevel: 'all',
          intraOpNumThreads: threads,
          interOpNumThreads: 1,
          executionMode: 'sequential',
          extra: { session: { 'intra_op.allow_spinning': '0', 'inter_op.allow_spinning': '0' } },
        });
        if (!session.outputNames.includes('waveform') || !session.outputNames.includes('durations'))
          throw new Error('The bundled model lacks duration output.');
      })().catch((error) => {
        loadPromise = undefined;
        throw error;
      });
    await loadPromise;
  }
  async function voicePack(id) {
    if (!packs.has(id)) {
      const bytes = await readAsset(manifest.voices[id]);
      if (bytes.length !== 510 * 256 * 4) throw new Error('Unexpected bundled voice shape.');
      packs.set(
        id,
        new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
      );
    }
    return packs.get(id);
  }
  async function generate(input, signal) {
    const { text, voice } = validateSpeechInput(input);
    if (occupied)
      throw new VoiceError(
        429,
        'VOICE_BUSY',
        'The voice instance is generating another passage. Retry shortly.',
      );
    occupied = true;
    const began = performance.now();
    let feeds;
    let output;
    try {
      signal?.throwIfAborted();
      await load();
      signal?.throwIfAborted();
      const phonemeStart = performance.now();
      const { ids, groups } = await preparePhonemes(text, voice.startsWith('b') ? 'b' : 'a', vocab);
      const phonemizeSeconds = (performance.now() - phonemeStart) / 1000;
      signal?.throwIfAborted();
      const pack = await voicePack(voice);
      const count = ids.length - 2;
      const style = pack.slice((count - 1) * 256, count * 256);
      if (style.length !== 256)
        throw new VoiceError(422, 'STYLE_RANGE', 'This passage exceeds the voice style range.');
      feeds = {
        input_ids: new ort.Tensor('int64', ids, [1, ids.length]),
        style: new ort.Tensor('float32', style, [1, 256]),
        speed: new ort.Tensor('float32', Float32Array.of(1), [1]),
      };
      const inferenceStart = performance.now();
      output = await session.run(feeds);
      const inferenceSeconds = (performance.now() - inferenceStart) / 1000;
      signal?.throwIfAborted();
      const pcm = output.waveform?.data;
      const rawDurations = output.durations?.data;
      if (!(pcm instanceof Float32Array) || !rawDurations || rawDurations.length !== ids.length)
        throw new VoiceError(
          502,
          'INVALID_OUTPUT',
          'The model returned an invalid waveform or duration output.',
        );
      const frames = decoderDurationFrames(rawDurations);
      const frameSum = frames.reduce((sum, frame) => sum + frame, 0);
      if (pcm.length !== frameSum * 600)
        throw new VoiceError(
          502,
          'DURATION_MISMATCH',
          'Model duration frames do not match the generated waveform.',
        );
      const duration = pcm.length / SAMPLE_RATE;
      const timings = timingsFromDurations(groups, frames, duration);
      if (!timings.length)
        throw new VoiceError(422, 'NO_TIMINGS', 'This passage has no alignable spoken words.');
      const wav = pcmToWav(pcm);
      return {
        audioBase64: wav.toString('base64'),
        mimeType: 'audio/wav',
        duration,
        timings,
        timing: 'model',
        sourceText: text,
        model: MODEL_ID,
        metrics: {
          totalSeconds: (performance.now() - began) / 1000,
          phonemizeSeconds,
          inferenceSeconds,
          phonemes: count,
          audioSamples: pcm.length,
          durationFrames: frameSum,
        },
      };
    } finally {
      if (feeds) for (const tensor of Object.values(feeds)) tensor.dispose();
      if (output) for (const tensor of Object.values(output)) tensor.dispose();
      occupied = false;
    }
  }
  return {
    generate,
    async warmup(voice = 'af_heart', signal) {
      const start = performance.now();
      await generate({ text: 'Ready.', model: MODEL_ID, voice }, signal);
      return {
        ok: true,
        ready: true,
        model: MODEL_ID,
        voice,
        primed: true,
        warmupSeconds: (performance.now() - start) / 1000,
      };
    },
    state: () => ({ loaded: !!session, busy: occupied, threads }),
    async release() {
      if (occupied) throw new Error('Cannot release an active model.');
      if (session) await session.release();
      session = undefined;
      loadPromise = undefined;
      packs.clear();
    },
  };
}
