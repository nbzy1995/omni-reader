import {
  openModelAssetCache,
  retainModelAssetFallback,
  removeModelAssetFallback,
  type ModelAssetCache,
} from './model-asset-cache';
import type { NarrationAudio, WordTiming } from './types';

export const BROWSER_VOICE_MODELS = [
  { id: 'kokoro-q8', label: 'Kokoro · Q8', bytes: 92361055 },
  { id: 'kokoro-q8f16', label: 'Kokoro · Q8/F16', bytes: 86072942 },
  { id: 'kitten-pico-en', label: 'Kitten · Pico', bytes: 30857318 },
] as const;
const KITTEN_VOICES = [
  { id: 'eleanor', label: 'Eleanor' },
  { id: 'edith', label: 'Edith' },
  { id: 'otis', label: 'Otis' },
  { id: 'frank', label: 'Frank' },
];
const KOKORO_VOICES = [
  { id: 'af_heart', label: 'Heart' },
  { id: 'af_bella', label: 'Bella' },
  { id: 'af_nicole', label: 'Nicole' },
  { id: 'am_adam', label: 'Adam' },
  { id: 'am_michael', label: 'Michael' },
  { id: 'bf_emma', label: 'Emma' },
  { id: 'bm_george', label: 'George' },
];
export const browserVoicesForModel = (model: string) =>
  model === 'kitten-pico-en' ? KITTEN_VOICES : KOKORO_VOICES;
const defaultVoice = (model: string) => browserVoicesForModel(model)[0].id;

export interface BrowserVoiceState {
  model: string;
  status: 'not-installed' | 'installing' | 'installed' | 'loading' | 'ready' | 'error';
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  persistent?: boolean;
  storageAvailableBytes?: number;
  error?: string;
}
interface Asset {
  url: string;
  bytes: number;
  sha256: string;
}
interface Model {
  bytes: number;
  sha256: string;
  parts: Asset[];
  engine?: 'kitten2' | 'kokoro';
  tokenizer?: Asset;
  assets?: Record<string, Asset>;
  voiceIds?: string[];
}
interface Manifest {
  revision: string;
  models: Record<string, Model>;
  voices: Record<string, Asset>;
  tokenizer: Asset;
  config?: Asset;
  sampleRate: number;
  runtime?: { url: string; sha256: string };
}
interface WorkerResult {
  id: number;
  ok: boolean;
  error?: string;
  pcm?: Float32Array;
  sampleRate?: number;
  duration?: number;
  timings?: WordTiming[];
}
interface AssetStore {
  model: string;
  cache: ModelAssetCache;
  memory: Map<string, ArrayBuffer>;
  persistent: boolean;
  complete: boolean;
}
const PREFIX = 'cadence-voice-v1-';
const listeners = new Set<(state: BrowserVoiceState) => void>();
let state: BrowserVoiceState = {
  model: 'kokoro-q8',
  status: 'not-installed',
  progress: 0,
  downloadedBytes: 0,
  totalBytes: 92361055,
};
let manifestPromise: Promise<Manifest> | undefined;
let installer: AbortController | undefined;
let worker: Worker | undefined;
let loadedModel = '';
let loadedVoice = '';
let epoch = 0;
let requestId = 0;
let loadPromise: Promise<void> | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let activeStore: AssetStore | undefined;
const pending = new Map<
  number,
  { resolve: (value: WorkerResult) => void; reject: (error: Error) => void; cleanup: () => void }
>();

const abortError = () => new DOMException('Cancelled', 'AbortError');
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));
function publish(next: BrowserVoiceState) {
  state = next;
  for (const listener of listeners) listener({ ...state });
}
function storageAvailable() {
  if (
    typeof window === 'undefined' ||
    !window.isSecureContext ||
    !('caches' in window) ||
    typeof Worker === 'undefined'
  ) {
    throw new Error('Local voices need a secure browser with model storage enabled.');
  }
}
async function manifest() {
  storageAvailable();
  if (!manifestPromise)
    manifestPromise = fetch('/models/kokoro/manifest.json', { cache: 'no-store' })
      .then(async (response) => {
        if (!response.ok) throw new Error('Could not load the model catalog.');
        return (await response.json()) as Manifest;
      })
      .catch((error) => {
        manifestPromise = undefined;
        throw error;
      });
  return manifestPromise;
}
function modelInfo(data: Manifest, model: string) {
  const result = data.models[model];
  if (!result || !BROWSER_VOICE_MODELS.some((item) => item.id === model))
    throw new Error('Choose a supported local model.');
  return result;
}
const cacheName = (data: Manifest, model: string) => `${PREFIX}${data.revision}-${model}`;
const marker = (model: string) => `/__cadence-installed/${model}`;
async function complete(cache: ModelAssetCache, data: Manifest, model: string) {
  if (!(await cache.match(marker(model)))) return false;
  for (const asset of requiredAssets(data, model))
    if (!(await cache.match(asset.url))) return false;
  return true;
}
function requiredAssets(data: Manifest, model: string) {
  const info = modelInfo(data, model);
  return [...info.parts, info.tokenizer || data.tokenizer, ...Object.values(info.assets || {})];
}
/** Synchronous selected-runtime check; no storage reads, fetches or inference. */
export function isBrowserVoiceReady(model: string, voice: string): boolean {
  return !!worker && loadedModel === model && loadedVoice === voice;
}
/** Exact synthesis revision for persistent audio. This only reads the catalog;
 * it never installs, loads, unloads or substitutes a selected model/voice. */
export async function getBrowserVoiceIdentity(settings: {
  model: string;
  voice: string;
}): Promise<string> {
  const data = await manifest();
  const info = modelInfo(data, settings.model);
  const voice = data.voices[settings.voice];
  if (!voice || (info.voiceIds && !info.voiceIds.includes(settings.voice)))
    throw new Error('Choose a voice for the selected model.');
  const hashes = [
    info.sha256,
    voice.sha256,
    (info.tokenizer || data.tokenizer).sha256,
    ...Object.entries(info.assets || {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, asset]) => `${name}:${asset.sha256}`),
  ];
  return JSON.stringify([
    'cadence-browser-synthesis-v1',
    settings.model,
    settings.voice,
    info.engine || 'kokoro',
    data.revision,
    data.sampleRate,
    hashes,
    data.config?.sha256 || '',
    data.runtime?.sha256 || 'ort-web-1.24.3-frontend-v1',
    'native-speed-1',
  ]);
}
export function subscribeBrowserVoice(callback: (value: BrowserVoiceState) => void) {
  listeners.add(callback);
  callback({ ...state });
  return () => {
    listeners.delete(callback);
  };
}
export async function inspectBrowserVoice(model: string): Promise<BrowserVoiceState> {
  const data = await manifest();
  const info = modelInfo(data, model);
  if (state.model === model && ['installing', 'loading', 'ready'].includes(state.status))
    return { ...state };
  const installed = await complete(await openModelAssetCache(cacheName(data, model)), data, model);
  const totalBytes =
    requiredAssets(data, model).reduce((sum, asset) => sum + asset.bytes, 0) +
    (data.voices[defaultVoice(model)]?.bytes || 0);
  return {
    model,
    status: loadedModel === model && worker ? 'ready' : installed ? 'installed' : 'not-installed',
    progress: installed ? 100 : 0,
    downloadedBytes: installed ? totalBytes : 0,
    totalBytes,
    persistent: installed,
  };
}
async function verify(bytes: ArrayBuffer, asset: Asset) {
  if (bytes.byteLength !== asset.bytes)
    throw new Error('The model download is incomplete. Try Install again.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = [...new Uint8Array(digest)]
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('');
  if (hash !== asset.sha256)
    throw new Error('The model download failed its integrity check. Try Install again.');
}
async function getAsset(
  store: AssetStore,
  asset: Asset,
  signal?: AbortSignal,
  progress?: (bytes: number) => void,
) {
  const { cache, memory } = store;
  const held = memory.get(asset.url);
  if (held) {
    signal?.throwIfAborted();
    progress?.(held.byteLength);
    return held;
  }
  const cached = await cache.match(asset.url);
  if (cached) {
    const bytes = await cached.arrayBuffer();
    try {
      await verify(bytes, asset);
      signal?.throwIfAborted();
      progress?.(bytes.byteLength);
      return bytes;
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error;
      await cache.delete(asset.url);
    }
  }
  const response = await fetch(asset.url, { signal, cache: 'no-store' });
  if (!response.ok || !response.body)
    throw new Error(`Could not download the model (${response.status}).`);
  const reader = response.body.getReader();
  const bytes = new Uint8Array(asset.bytes);
  let received = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (received + value.byteLength > bytes.byteLength)
        throw new Error('The model download has an unexpected size.');
      bytes.set(value, received);
      received += value.byteLength;
      progress?.(value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== asset.bytes)
    throw new Error('The model download was interrupted. Try Install again.');
  await verify(bytes.buffer, asset);
  signal?.throwIfAborted();
  if (store.persistent) {
    try {
      await cache.put(
        asset.url,
        new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }),
        signal,
      );
    } catch (error) {
      if ((error as Error).name !== 'QuotaExceededError') throw error;
      store.persistent = false;
    }
  }
  if (!store.persistent) memory.set(asset.url, bytes.buffer);
  return bytes.buffer;
}
function stopWorker() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  worker?.terminate();
  worker = undefined;
  loadedModel = '';
  loadedVoice = '';
  for (const request of pending.values()) {
    request.cleanup();
    request.reject(abortError());
  }
  pending.clear();
}
function armIdleUnload() {
  if (idleTimer) clearTimeout(idleTimer);
  // The playback buffer is bounded to less than 40 seconds. After two minutes
  // without inference, release the entire runtime heap; installed files remain.
  idleTimer = setTimeout(() => {
    if (!pending.size && !installer) unloadBrowserVoice();
    else armIdleUnload();
  }, 120000);
}
export function unloadBrowserVoice() {
  epoch++;
  loadPromise = undefined;
  const oldModel = loadedModel || state.model;
  stopWorker();
  activeStore?.memory.clear();
  activeStore = undefined;
  if (state.model === oldModel && (state.status === 'ready' || state.status === 'loading'))
    publish({
      ...state,
      status: state.persistent === false ? 'not-installed' : 'installed',
      error: undefined,
    });
}
export function cancelBrowserVoiceInstallation() {
  if (!installer) return;
  installer.abort();
  installer = undefined;
  epoch++;
  loadPromise = undefined;
  stopWorker();
  activeStore?.memory.clear();
  activeStore = undefined;
  publish({ ...state, status: 'not-installed', error: undefined });
}
function call(
  message: Record<string, unknown>,
  transfers: Transferable[] = [],
  signal?: AbortSignal,
): Promise<WorkerResult> {
  signal?.throwIfAborted();
  if (!worker) return Promise.reject(new Error('Load the voice model first.'));
  const id = ++requestId;
  return new Promise((resolve, reject) => {
    const aborted = () => {
      pending.delete(id);
      // Skip queued work for abandoned seeks without reloading or replacing
      // the selected model. A native WASM call already running must finish.
      try {
        worker?.postMessage({ type: 'cancel', requestId: id });
      } catch {}
      reject(abortError());
    };
    const cleanup = () => signal?.removeEventListener('abort', aborted);
    pending.set(id, { resolve, reject, cleanup });
    signal?.addEventListener('abort', aborted, { once: true });
    try {
      worker!.postMessage({ ...message, id }, transfers);
    } catch (error) {
      pending.delete(id);
      cleanup();
      reject(error);
    }
  });
}
async function voiceBytes(data: Manifest, store: AssetStore, voice: string, signal?: AbortSignal) {
  const asset = data.voices[voice];
  if (!asset) throw new Error('Choose an available voice for this model.');
  const bytes = await getAsset(store, asset, signal);
  // Voice styles are cheap, but retain only the selected one on disk.
  for (const [id, other] of Object.entries(data.voices))
    if (id !== voice) {
      await store.cache.delete(other.url);
      store.memory.delete(other.url);
    }
  return bytes;
}
async function load(model: string, voice: string, expectedEpoch: number, prime: boolean) {
  const data = await manifest();
  const info = modelInfo(data, model);
  if (info.voiceIds && !info.voiceIds.includes(voice))
    throw new Error('Choose a voice for the selected model.');
  const totalBytes =
    requiredAssets(data, model).reduce((sum, asset) => sum + asset.bytes, 0) +
    (data.voices[voice]?.bytes || 0);
  const cache = await openModelAssetCache(cacheName(data, model));
  const store =
    activeStore?.model === model
      ? activeStore
      : {
          model,
          cache,
          memory: new Map<string, ArrayBuffer>(),
          persistent: true,
          complete: await complete(cache, data, model),
        };
  if (!store.complete && loadedModel !== model)
    throw new Error('Install the selected model first.');
  if (expectedEpoch !== epoch) throw abortError();
  if (loadedModel === model && worker) {
    if (loadedVoice !== voice) {
      const bytes = await voiceBytes(data, store, voice);
      if (expectedEpoch !== epoch) throw abortError();
      await call({ type: 'voice', voice: bytes, voiceId: voice }, [bytes]);
      loadedVoice = voice;
      store.memory.clear();
    }
    armIdleUnload();
    return;
  }
  stopWorker();
  activeStore = store;
  publish({
    model,
    status: 'loading',
    progress: 100,
    downloadedBytes: totalBytes,
    totalBytes,
    persistent: store.persistent,
    storageAvailableBytes: state.storageAvailableBytes,
  });
  const modelBytes = new Uint8Array(info.bytes);
  let offset = 0;
  for (const part of info.parts) {
    const bytes = await getAsset(store, part);
    modelBytes.set(new Uint8Array(bytes), offset);
    offset += bytes.byteLength;
    store.memory.delete(part.url);
    if (expectedEpoch !== epoch) throw abortError();
  }
  const tokenizerBytes = await getAsset(store, info.tokenizer || data.tokenizer);
  const tokenizer = JSON.parse(new TextDecoder().decode(tokenizerBytes));
  const assets: Record<string, ArrayBuffer> = {};
  for (const [name, asset] of Object.entries(info.assets || {}))
    assets[name] = await getAsset(store, asset);
  const selectedVoice = await voiceBytes(data, store, voice);
  if (expectedEpoch !== epoch) throw abortError();
  // A separately bundled static worker avoids framework DOM/HMR injection and
  // works identically in development and the deployed reader.
  const workerUrl = data.runtime
    ? `${data.runtime.url}?v=${data.runtime.sha256}`
    : '/voice-runtime/cadence-voice-worker.js';
  const current = new Worker(workerUrl, { type: 'module', name: 'cadence-local-voice' });
  worker = current;
  current.onmessage = ({ data: result }: MessageEvent<WorkerResult>) => {
    const request = pending.get(result.id);
    if (!request) return;
    pending.delete(result.id);
    request.cleanup();
    if (result.ok) request.resolve(result);
    else request.reject(new Error(result.error || 'Voice generation failed.'));
  };
  current.onerror = (event) => {
    console.error('Voice worker error', event.filename, event.lineno, event.message);
    const error = new Error(event.message || 'The voice worker stopped. Try Load again.');
    for (const request of pending.values()) {
      request.cleanup();
      request.reject(error);
    }
    pending.clear();
    if (worker === current) {
      stopWorker();
      publish({ ...state, status: 'error', error: error.message });
    }
  };
  await call(
    {
      type: 'load',
      prime,
      model: modelBytes.buffer,
      engine: info.engine || 'kokoro',
      assets,
      voice: selectedVoice,
      voiceId: voice,
      vocab: tokenizer.model?.vocab || tokenizer,
      runtimeBase: new URL('/voice-runtime/', window.location.href).href,
    },
    [modelBytes.buffer, selectedVoice, ...Object.values(assets)],
  );
  store.memory.clear();
  if (!store.persistent) {
    await caches.delete(cacheName(data, model));
    await removeModelAssetFallback(cacheName(data, model)).catch(() => {});
    store.cache = await openModelAssetCache(cacheName(data, model));
  }
  if (expectedEpoch !== epoch) throw abortError();
  loadedModel = model;
  loadedVoice = voice;
  publish({
    model,
    status: 'ready',
    progress: 100,
    downloadedBytes: totalBytes,
    totalBytes,
    persistent: store.persistent,
    storageAvailableBytes: state.storageAvailableBytes,
  });
  armIdleUnload();
}
export async function loadBrowserVoice(
  model: string,
  voice = defaultVoice(model),
  options: { prime?: boolean } = {},
) {
  if (loadPromise) await loadPromise;
  const expectedEpoch = epoch;
  loadPromise = load(model, voice, expectedEpoch, options.prime !== false).catch((error) => {
    if (expectedEpoch === epoch && (error as Error).name !== 'AbortError') {
      stopWorker();
      activeStore?.memory.clear();
      activeStore = undefined;
      publish({ ...state, model, status: 'error', error: describe(error) });
    }
    throw error;
  });
  const mine = loadPromise;
  try {
    await mine;
  } finally {
    if (loadPromise === mine) loadPromise = undefined;
  }
}
export async function installBrowserVoice(model: string, voice = defaultVoice(model)) {
  cancelBrowserVoiceInstallation();
  unloadBrowserVoice();
  const controller = new AbortController();
  installer = controller;
  const expectedEpoch = epoch;
  publish({
    model,
    status: 'installing',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: BROWSER_VOICE_MODELS.find((item) => item.id === model)?.bytes || 0,
  });
  try {
    const data = await manifest();
    const info = modelInfo(data, model);
    controller.signal.throwIfAborted();
    if (expectedEpoch !== epoch) throw abortError();
    const asset = data.voices[voice];
    if (!asset) throw new Error('Choose an available voice for this model.');
    if (info.voiceIds && !info.voiceIds.includes(voice))
      throw new Error('Choose a voice for the selected model.');
    const totalBytes =
      requiredAssets(data, model).reduce((sum, asset) => sum + asset.bytes, 0) + asset.bytes;
    const estimate = await navigator.storage?.estimate().catch(() => undefined);
    controller.signal.throwIfAborted();
    if (expectedEpoch !== epoch) throw abortError();
    const storageAvailableBytes =
      estimate?.quota === undefined
        ? undefined
        : Math.max(0, estimate.quota - (estimate.usage || 0));
    publish({
      model,
      status: 'installing',
      progress: 0,
      downloadedBytes: 0,
      totalBytes,
      persistent: true,
      storageAvailableBytes,
    });
    // Explicitly installing another model replaces the previous weights; books
    // and reading positions live in a separate database and are never removed.
    for (const name of await caches.keys()) {
      controller.signal.throwIfAborted();
      if (expectedEpoch !== epoch) throw abortError();
      if (name.startsWith(PREFIX) && name !== cacheName(data, model)) await caches.delete(name);
    }
    controller.signal.throwIfAborted();
    await retainModelAssetFallback(cacheName(data, model), controller.signal).catch((error) => {
      controller.signal.throwIfAborted();
      if ((error as Error).name === 'AbortError') throw error;
    });
    controller.signal.throwIfAborted();
    if (expectedEpoch !== epoch) throw abortError();
    const cache = await openModelAssetCache(cacheName(data, model));
    let downloadedBytes = 0;
    const store: AssetStore = {
      model,
      cache,
      memory: new Map(),
      persistent: true,
      complete: false,
    };
    activeStore = store;
    const progress = (bytes: number) => {
      downloadedBytes += bytes;
      if (expectedEpoch === epoch)
        publish({
          model,
          status: 'installing',
          progress: Math.min(100, (downloadedBytes / totalBytes) * 100),
          downloadedBytes,
          totalBytes,
          persistent: store.persistent,
          storageAvailableBytes,
        });
    };
    for (const part of [...requiredAssets(data, model), asset]) {
      await getAsset(store, part, controller.signal, progress);
      controller.signal.throwIfAborted();
    }
    store.complete = true;
    if (store.persistent) {
      try {
        await cache.put(marker(model), new Response(data.revision), controller.signal);
      } catch (error) {
        if ((error as Error).name !== 'QuotaExceededError') throw error;
        store.persistent = false;
      }
    }
    controller.signal.throwIfAborted();
    publish({
      model,
      status: 'installed',
      progress: 100,
      downloadedBytes: totalBytes,
      totalBytes,
      persistent: store.persistent,
      storageAvailableBytes,
    });
    // The same button performs runtime initialization and a real kernel warmup.
    await loadBrowserVoice(model, voice);
  } catch (error) {
    if (expectedEpoch === epoch && (error as Error).name !== 'AbortError') {
      activeStore?.memory.clear();
      activeStore = undefined;
      publish({ ...state, model, status: 'error', error: describe(error) });
    }
    throw error;
  } finally {
    if (installer === controller) installer = undefined;
  }
}
export async function removeBrowserVoice(model: string) {
  if (installer && state.model === model) cancelBrowserVoiceInstallation();
  if (loadedModel === model || state.model === model) unloadBrowserVoice();
  const data = await manifest();
  const info = modelInfo(data, model);
  await caches.delete(cacheName(data, model));
  await removeModelAssetFallback(cacheName(data, model));
  publish({
    model,
    status: 'not-installed',
    progress: 0,
    downloadedBytes: 0,
    totalBytes: info.bytes,
  });
}
export function pcmWav(pcm: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const value = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, value < 0 ? value * 32768 : value * 32767, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
export async function synthesizeBrowserVoice(
  text: string,
  settings: { model: string; voice: string },
  signal?: AbortSignal,
): Promise<NarrationAudio> {
  signal?.throwIfAborted();
  // On-demand Play should spend its first inference on the requested source.
  // Explicit Install/Load still primes kernels before reporting readiness.
  await loadBrowserVoice(settings.model, settings.voice, { prime: false });
  signal?.throwIfAborted();
  if (idleTimer) clearTimeout(idleTimer);
  try {
    const result = await call({ type: 'generate', text }, [], signal);
    if (!result.pcm || !result.sampleRate || !result.duration || !result.timings)
      throw new Error('The voice model returned incomplete audio.');
    return {
      audio: pcmWav(result.pcm, result.sampleRate),
      pcm: result.pcm,
      sampleRate: result.sampleRate,
      duration: result.duration,
      timings: result.timings,
      timing: 'model',
      model: settings.model,
    };
  } finally {
    armIdleUnload();
  }
}
