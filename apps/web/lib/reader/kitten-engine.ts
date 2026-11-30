import * as ort from 'onnxruntime-web/wasm';
import type { WordTiming } from './types';

/**
 * KittenML/kitten-tts-2-pico, English int8. Apache-2.0 model/voice packs.
 * Training/inference recipe: KittenML/KittenTTS@5802f6b956844919ecf210f4e55f4750a6ad7c6f
 * kittenml/kittentts2_tiny/model.py. The graph itself returns integer decoder
 * frame counts; no word durations are estimated from text or audio length.
 */
export const KITTEN_SAMPLE_RATE = 24_000;
export const KITTEN_SAMPLES_PER_FRAME = 600;
export const KITTEN_MAX_PHONEMES = 350;

export interface KittenPhonemeGroup {
  /** Exact UTF-16 offsets into the original source text. */
  charStart: number;
  charEnd: number;
  /** Half-open model-token span, including the leading BOS in the indexing. */
  tokenStart: number;
  tokenEnd: number;
}
export interface KittenPhrase {
  ids: BigInt64Array;
  groups: KittenPhonemeGroup[];
}
export type KittenPrepare = (text: string, vocab: Record<string, number>) => Promise<KittenPhrase>;
export interface KittenLoad {
  model: ArrayBuffer;
  /** Exactly one float32 [510,256] voice pack, in little-endian order. */
  voice: ArrayBuffer;
  vocab: Record<string, number>;
  prepare: KittenPrepare;
  runtimeBase?: string;
}
export interface KittenAudio {
  pcm: Float32Array;
  timings: WordTiming[];
  duration: number;
  sampleRate: number;
}

const abort = () => new DOMException('Cancelled', 'AbortError');
const invalid = (message: string) =>
  new Error(`Cannot align this passage to Kitten’s speech: ${message}`);

export function validateKittenPhrase(
  text: string,
  phrase: KittenPhrase,
  vocab: Record<string, number>,
) {
  const { ids, groups } = phrase;
  if (
    !(ids instanceof BigInt64Array) ||
    ids.length < 4 ||
    ids[0] !== BigInt(0) ||
    ids[ids.length - 2] !== BigInt(10) ||
    ids[ids.length - 1] !== BigInt(0)
  ) {
    throw invalid('the text frontend returned invalid model tokens.');
  }
  if (ids.length - 3 > KITTEN_MAX_PHONEMES) {
    throw invalid(
      `PHONEME_LIMIT: this phrase has ${ids.length - 3} phonemes; the model accepts at most ${KITTEN_MAX_PHONEMES}. No text was truncated.`,
    );
  }
  const allowed = new Set(Object.values(vocab));
  for (let i = 1; i < ids.length - 2; i++) {
    const value = Number(ids[i]);
    if (!Number.isSafeInteger(value) || !allowed.has(value))
      throw invalid('the text frontend returned an unknown phoneme.');
  }
  if (!groups.length) throw invalid('the source text contains no mapped spoken words.');
  let charEnd = 0;
  let tokenEnd = 1;
  for (const group of groups) {
    if (
      ![group.charStart, group.charEnd, group.tokenStart, group.tokenEnd].every(
        Number.isSafeInteger,
      ) ||
      group.charStart < charEnd ||
      group.charEnd <= group.charStart ||
      group.charEnd > text.length ||
      group.tokenStart < tokenEnd ||
      group.tokenEnd <= group.tokenStart ||
      group.tokenEnd > ids.length - 2
    ) {
      throw invalid('the source-to-phoneme spans are invalid.');
    }
    charEnd = group.charEnd;
    tokenEnd = group.tokenEnd;
  }
  let current = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]/gu)) {
    const offset = match.index;
    while (current < groups.length && groups[current].charEnd <= offset) current++;
    if (current >= groups.length || groups[current].charStart > offset) {
      throw invalid('a source word has no spoken model-token span. No text was skipped.');
    }
  }
}

/** Actual token-frame boundaries, adjusted only by samples removed from PCM. */
export function kittenWordTimings(
  groups: KittenPhonemeGroup[],
  frames: ArrayLike<number | bigint>,
  pcmFrames: number,
  leadSamples = 0,
  trailSamples = 0,
): WordTiming[] {
  if (
    frames.length < 4 ||
    frames.length > KITTEN_MAX_PHONEMES + 3 ||
    !Number.isSafeInteger(pcmFrames) ||
    pcmFrames <= 0 ||
    !Number.isSafeInteger(leadSamples) ||
    leadSamples < 0 ||
    !Number.isSafeInteger(trailSamples) ||
    trailSamples < 0 ||
    leadSamples + trailSamples >= pcmFrames
  ) {
    throw invalid('the decoder returned invalid audio metadata.');
  }
  const prefix = new Float64Array(frames.length + 1);
  for (let i = 0; i < frames.length; i++) {
    const value = Number(frames[i]);
    if (!Number.isSafeInteger(value) || value < 1)
      throw invalid('the decoder returned invalid phoneme frame counts.');
    prefix[i + 1] = prefix[i] + value;
  }
  if (prefix[frames.length] * KITTEN_SAMPLES_PER_FRAME !== pcmFrames) {
    throw invalid('the actual decoder frames do not match the waveform.');
  }
  const audioFrames = pcmFrames - leadSamples - trailSamples;
  return groups.map((group) => {
    if (
      !Number.isSafeInteger(group.tokenStart) ||
      !Number.isSafeInteger(group.tokenEnd) ||
      group.tokenStart < 1 ||
      group.tokenEnd <= group.tokenStart ||
      group.tokenEnd > frames.length - 2
    ) {
      throw invalid('a word refers to invalid model tokens.');
    }
    const startSamples = prefix[group.tokenStart] * KITTEN_SAMPLES_PER_FRAME - leadSamples;
    const endSamples = prefix[group.tokenEnd] * KITTEN_SAMPLES_PER_FRAME - leadSamples;
    if (startSamples < 0 || endSamples <= startSamples || endSamples > audioFrames) {
      throw invalid('a predicted word lies outside the generated audio.');
    }
    return {
      charStart: group.charStart,
      charEnd: group.charEnd,
      start: startSamples / KITTEN_SAMPLE_RATE,
      end: endSamples / KITTEN_SAMPLE_RATE,
    };
  });
}

/** One voice and one inference session per worker. The owner terminates its
 * worker on model switch to release ONNX Runtime's complete WASM heap. */
export class KittenEngine {
  private session?: ort.InferenceSession;
  private voice?: Float32Array;
  private vocab?: Record<string, number>;
  private prepare?: KittenPrepare;
  private generation = 0;
  private active?: Promise<KittenAudio>;

  async load(options: KittenLoad) {
    const generation = this.generation + 1;
    await this.dispose();
    if (generation !== this.generation) throw abort();
    if (!options.model.byteLength || typeof options.prepare !== 'function')
      throw new Error('The Kitten model installation is incomplete.');
    this.setVoice(options.voice);
    if (options.runtimeBase) ort.env.wasm.wasmPaths = options.runtimeBase;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.logLevel = 'error';
    let session: ort.InferenceSession;
    try {
      session = await ort.InferenceSession.create(options.model, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      });
    } catch (error) {
      if (generation === this.generation) this.voice = undefined;
      throw error;
    }
    if (generation !== this.generation) {
      await session.release();
      throw abort();
    }
    if (
      !session.inputNames.includes('input_ids') ||
      !session.inputNames.includes('style') ||
      !session.inputNames.includes('speed') ||
      !session.outputNames.includes('waveform') ||
      !session.outputNames.includes('durations')
    ) {
      await session.release();
      this.voice = undefined;
      throw new Error('This Kitten model does not expose its decoder timing output.');
    }
    this.session = session;
    this.vocab = options.vocab;
    this.prepare = options.prepare;
  }

  setVoice(bytes: ArrayBuffer) {
    if (bytes.byteLength !== 510 * 256 * Float32Array.BYTES_PER_ELEMENT)
      throw new Error('The Kitten voice file is incomplete.');
    const next = new Float32Array(bytes);
    if (!next.every(Number.isFinite)) throw new Error('The Kitten voice file is invalid.');
    this.voice = next;
  }

  generate(text: string, options: { keepStart?: boolean } = {}): Promise<KittenAudio> {
    if (this.active)
      return Promise.reject(new Error('Only one Kitten speech request can run at a time.'));
    const work = this.run(text, options);
    this.active = work;
    void work
      .finally(() => {
        if (this.active === work) this.active = undefined;
      })
      .catch(() => {});
    return work;
  }

  private async run(text: string, options: { keepStart?: boolean }): Promise<KittenAudio> {
    const { session, voice, vocab, prepare, generation } = this;
    if (!session || !voice || !vocab || !prepare)
      throw new Error('Load the Kitten voice model first.');
    const phrase = await prepare(text, vocab);
    if (generation !== this.generation) throw abort();
    validateKittenPhrase(text, phrase, vocab);
    // Exact official KittenTTS2 Tiny style row: min(len(tokens)-1, 509).
    const row = Math.min(phrase.ids.length - 1, 509);
    const input = new ort.Tensor('int64', phrase.ids, [1, phrase.ids.length]);
    const style = new ort.Tensor('float32', voice.slice(row * 256, (row + 1) * 256), [1, 256]);
    const speed = new ort.Tensor('float32', Float32Array.of(1), [1]);
    let output: ort.InferenceSession.ReturnType | undefined;
    try {
      output = await session.run({ input_ids: input, style, speed });
      if (generation !== this.generation) throw abort();
      if (output.waveform?.type !== 'float32' || output.durations?.type !== 'int64')
        throw invalid('the decoder returned unexpected output types.');
      const raw = output.waveform.data as Float32Array;
      const frames = output.durations.data as BigInt64Array;
      if (frames.length !== phrase.ids.length)
        throw invalid('the decoder returned incomplete phoneme timing.');
      // Unlike Kokoro, Kitten does not subtract three BOS frames. Preserve the
      // first start pause. Continuation chunks may trim only the explicit BOS
      // duration, retaining one frame as specified by the official recipe.
      let lead =
        options.keepStart === false
          ? Math.max(0, Number(frames[0]) - 1) * KITTEN_SAMPLES_PER_FRAME
          : 0;
      let trail = Math.max(0, Number(frames[frames.length - 1]) - 1) * KITTEN_SAMPLES_PER_FRAME;
      if (lead + trail + KITTEN_SAMPLES_PER_FRAME >= raw.length) {
        lead = 0;
        trail = 0;
      }
      const timings = kittenWordTimings(phrase.groups, frames, raw.length, lead, trail);
      const pcm = new Float32Array(raw.length - lead - trail);
      for (let i = 0; i < pcm.length; i++) {
        const value = raw[i + lead];
        if (!Number.isFinite(value))
          throw new Error('The voice model returned invalid audio samples.');
        pcm[i] = Math.max(-1, Math.min(1, value));
      }
      const fade = Math.min(120, Math.floor(pcm.length / 8));
      for (let i = 0; i < fade; i++) {
        const fraction = fade > 1 ? i / (fade - 1) : 1;
        pcm[i] *= fraction;
        pcm[pcm.length - 1 - i] *= fraction;
      }
      return {
        pcm,
        timings,
        duration: pcm.length / KITTEN_SAMPLE_RATE,
        sampleRate: KITTEN_SAMPLE_RATE,
      };
    } finally {
      input.dispose();
      style.dispose();
      speed.dispose();
      if (output) for (const tensor of Object.values(output)) tensor.dispose();
    }
  }

  async dispose() {
    this.generation++;
    const current = this.session;
    this.session = undefined;
    this.voice = undefined;
    this.vocab = undefined;
    this.prepare = undefined;
    if (this.active) await this.active.catch(() => {});
    if (current) await current.release();
  }
}
