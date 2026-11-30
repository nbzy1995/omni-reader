import * as ort from 'onnxruntime-web/wasm';
import { preparePhonemes, timingsFromDurations } from './browser-phonemes';
import { decoderDurationFrames } from './browser-durations';
import { KittenEngine } from './kitten-engine';
import { createKittenFrontend, type KittenFrontendAssets } from './kitten-phonemes';

type Request = {
  id: number;
  type: 'load' | 'voice' | 'generate' | 'cancel';
  requestId?: number;
  prime?: boolean;
  engine?: 'kokoro' | 'kitten2';
  assets?: Record<string, ArrayBuffer>;
  model?: ArrayBuffer;
  voice?: ArrayBuffer;
  voiceId?: string;
  vocab?: Record<string, number>;
  text?: string;
  runtimeBase?: string;
};
const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<Request>) => void) | null;
  postMessage: (data: unknown, transfer?: Transferable[]) => void;
};
let session: ort.InferenceSession | undefined;
let voice: Float32Array;
let voiceId = 'af_heart';
let vocab: Record<string, number>;
let sequence = Promise.resolve();
let kitten: KittenEngine | undefined;
let kittenFrontend: ReturnType<typeof createKittenFrontend> | undefined;
const queued = new Set<number>();
const cancelled = new Set<number>();
const checkCancelled = (id?: number) => {
  if (id !== undefined && cancelled.has(id)) throw new DOMException('Cancelled', 'AbortError');
};

async function generate(text: string, id?: number) {
  checkCancelled(id);
  if (kitten) return kitten.generate(text, { keepStart: false });
  if (!session || !voice || !vocab) throw new Error('Load the voice model first.');
  const { ids, groups } = await preparePhonemes(text, voiceId.startsWith('b') ? 'b' : 'a', vocab);
  checkCancelled(id);
  const count = ids.length - 2;
  // The official Kokoro pipeline selects pack[len(phonemes) - 1].
  const style = voice.slice((count - 1) * 256, count * 256);
  if (style.length !== 256) throw new Error('The selected voice does not support this passage.');
  const input = new ort.Tensor('int64', ids, [1, ids.length]);
  const ref = new ort.Tensor('float32', style, [1, 256]);
  const speed = new ort.Tensor('float32', Float32Array.of(1), [1]);
  let output: ort.InferenceSession.ReturnType | undefined;
  try {
    output = await session.run({ input_ids: input, style: ref, speed });
    if (!output.waveform || !output.durations)
      throw new Error('This model has no speech timing output.');
    const pcm = new Float32Array(output.waveform.data as Float32Array);
    const duration = pcm.length / 24000;
    if (!pcm.length || !Number.isFinite(duration))
      throw new Error('The voice model returned no audio.');
    const durations = output.durations.data as Float32Array;
    if (durations.length !== ids.length)
      throw new Error('The model returned incomplete phoneme timing.');
    const timings = timingsFromDurations(groups, decoderDurationFrames(durations), duration);
    return { pcm, duration, timings, sampleRate: 24000 };
  } finally {
    input.dispose();
    ref.dispose();
    speed.dispose();
    if (output) for (const tensor of Object.values(output)) tensor.dispose();
  }
}

scope.onmessage = ({ data }) => {
  // Cancellation is processed immediately instead of waiting behind inference.
  if (data.type === 'cancel') {
    if (data.requestId !== undefined && queued.has(data.requestId)) cancelled.add(data.requestId);
    return;
  }
  queued.add(data.id);
  sequence = sequence.then(async () => {
    try {
      // Let cancellation messages already waiting in the worker's event queue
      // run before another expensive inference starts.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      checkCancelled(data.id);
      if (data.type === 'load') {
        if (!data.model || !data.voice || !data.vocab || !data.runtimeBase)
          throw new Error('Incomplete model installation.');
        ort.env.wasm.wasmPaths = data.runtimeBase;
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
        ort.env.logLevel = 'error';
        // The main thread terminates the previous worker before a model change.
        // Also release an existing session if a caller reloads this worker.
        await session?.release();
        session = undefined;
        await kitten?.dispose();
        kitten = undefined;
        kittenFrontend?.dispose();
        kittenFrontend = undefined;
        if (data.engine === 'kitten2') {
          const assets = data.assets;
          if (!assets?.bartWeights)
            throw new Error('The English frontend is missing. Install the model again.');
          const parsed: Record<string, unknown> = {};
          for (const key of ['gold', 'silver', 'tokenizer', 'tagger', 'cmu', 'bartConfig']) {
            if (!assets[key])
              throw new Error('The English frontend is incomplete. Install the model again.');
            parsed[key] = JSON.parse(new TextDecoder().decode(assets[key]));
          }
          kittenFrontend = createKittenFrontend({
            ...parsed,
            bartWeights: assets.bartWeights,
          } as KittenFrontendAssets);
          kitten = new KittenEngine();
          await kitten.load({
            model: data.model,
            voice: data.voice,
            vocab: data.vocab,
            runtimeBase: data.runtimeBase,
            prepare: kittenFrontend.prepare,
          });
        } else {
          session = await ort.InferenceSession.create(data.model, {
            executionProviders: ['wasm'],
            graphOptimizationLevel: 'all',
          });
          voice = new Float32Array(data.voice);
          voiceId = data.voiceId || 'af_heart';
          vocab = data.vocab;
        }
        // Explicit Install/Load primes lazy kernels. A load requested by Play
        // skips this discarded pass: the first inference is the source text.
        if (data.prime !== false) await generate('Ready.');
        scope.postMessage({ id: data.id, ok: true });
      } else if (data.type === 'voice') {
        if (!data.voice) throw new Error('The voice file is missing.');
        if (kitten) kitten.setVoice(data.voice);
        else voice = new Float32Array(data.voice);
        voiceId = data.voiceId || 'af_heart';
        scope.postMessage({ id: data.id, ok: true });
      } else {
        const result = await generate(data.text || '', data.id);
        checkCancelled(data.id);
        scope.postMessage({ id: data.id, ok: true, ...result }, [result.pcm.buffer as ArrayBuffer]);
      }
    } catch (error) {
      scope.postMessage({
        id: data.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      queued.delete(data.id);
      cancelled.delete(data.id);
    }
  });
};
