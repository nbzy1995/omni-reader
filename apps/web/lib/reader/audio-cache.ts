import type { NarrationAudio, WordTiming } from './types';
import { validateVerifiedPassage } from './verified-passage';
import { inspectPcm } from './audio-integrity';

const DATABASE = 'cadence-audio-v1';
const STORE = 'prepared';
const UINT32_MAX = 0xffffffff;
let connection: Promise<IDBDatabase> | null = null;

export interface AudioCacheIdentity {
  documentId: string;
  sectionId: string;
  sourceText: string;
  model: string;
  voice: string;
  instruction: string;
  endpoint: string;
}

/** Identity includes exact source characters and every synthesis setting. */
export async function audioCacheKey(identity: AudioCacheIdentity): Promise<string> {
  const fields = [
    identity.documentId,
    identity.sectionId,
    identity.sourceText,
    identity.model,
    identity.voice,
    identity.instruction,
    identity.endpoint,
  ];
  if (fields.some((value) => typeof value !== 'string'))
    throw new Error('Prepared audio needs a complete source and voice identity.');
  if (!globalThis.crypto?.subtle)
    throw new Error(
      'Prepared audio requires a secure page. Open the reader over HTTPS or localhost.',
    );
  const bytes = new TextEncoder().encode(JSON.stringify(['cadence-audio-v1', ...fields]));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function storageError(error: unknown, action: string): Error {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'QuotaExceededError')
    return new Error(
      'Prepared audio was not saved: browser storage is full. Free site storage or remove saved audio, then prepare the chapter again. Current audio can still play during this session.',
    );
  if (name === 'SecurityError' || name === 'NotAllowedError')
    return new Error(
      `Cannot ${action} prepared audio because browser storage is blocked. Allow site storage or use a normal browser window.`,
    );
  const message = error instanceof Error ? error.message : String(error || 'Unknown storage error');
  return new Error(
    `Could not ${action} prepared audio. ${message} Reload the reader and try again.`,
  );
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined')
    return Promise.reject(
      new Error('This browser cannot store prepared audio. Use a browser with IndexedDB enabled.'),
    );
  if (!connection) {
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DATABASE, 1);
      } catch (error) {
        reject(storageError(error, 'open'));
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE))
          request.result.createObjectStore(STORE, { keyPath: 'key' });
      };
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        if (!settled) {
          settled = true;
          reject(storageError(request.error, 'open'));
        }
      };
      request.onblocked = () => {
        if (!settled) {
          settled = true;
          reject(
            new Error(
              'Prepared audio storage is waiting for another reader tab. Close other Omni Reader tabs, then retry.',
            ),
          );
        }
      };
    });
    connection = opening;
    void opening.catch(() => {
      if (connection === opening) connection = null;
    });
  }
  return connection;
}

function validateKey(key: string) {
  if (typeof key !== 'string' || !key.length)
    throw new Error('A prepared-audio cache key is required.');
}

function validateTimings(timings: WordTiming[], duration: number, context: string): void {
  if (!Array.isArray(timings)) throw new Error(`${context} has no valid word-timing list.`);
  let previousTime = -1;
  let previousCharacterEnd = 0;
  for (const timing of timings) {
    if (
      !timing ||
      !Number.isFinite(timing.start) ||
      !Number.isFinite(timing.end) ||
      timing.start < 0 ||
      timing.end < timing.start ||
      timing.start < previousTime
    )
      throw new Error(`${context} has invalid or unordered audio timestamps.`);
    if (timing.end > duration + 1e-9)
      throw new Error(`${context} has a word timestamp beyond the actual audio duration.`);
    if (
      !Number.isSafeInteger(timing.charStart) ||
      !Number.isSafeInteger(timing.charEnd) ||
      timing.charStart < previousCharacterEnd ||
      timing.charEnd <= timing.charStart
    )
      throw new Error(`${context} has invalid or overlapping source-character ranges.`);
    previousTime = timing.start;
    previousCharacterEnd = timing.charEnd;
  }
}

function validateMetadata(result: NarrationAudio, context: string): void {
  if (!result || !(result.audio instanceof Blob) || result.audio.size === 0)
    throw new Error(`${context} contains no audio file.`);
  if (!Number.isFinite(result.duration) || result.duration <= 0)
    throw new Error(`${context} has an invalid duration.`);
  if (
    !['model', 'forced-alignment', 'none'].includes(result.timing) ||
    typeof result.model !== 'string' ||
    !result.model
  )
    throw new Error(`${context} has invalid voice metadata.`);
  validateTimings(result.timings, result.duration, context);
}

interface PreparedRecord extends NarrationAudio {
  key: string;
  schema: 1;
  savedAt: number;
}

export async function readPreparedAudio(key: string): Promise<NarrationAudio | null> {
  validateKey(key);
  const db = await openDatabase();
  const record = await new Promise<PreparedRecord | undefined>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(STORE, 'readonly');
    } catch (error) {
      reject(storageError(error, 'read'));
      return;
    }
    const request = tx.objectStore(STORE).get(key);
    tx.oncomplete = () => resolve(request.result as PreparedRecord | undefined);
    tx.onerror = () => reject(storageError(tx.error || request.error, 'read'));
    tx.onabort = () => reject(storageError(tx.error || request.error, 'read'));
  });
  if (!record) return null;
  if (record.schema !== 1 || record.key !== key) {
    await clearPreparedAudio(key);
    return null;
  }
  try {
    validateMetadata(record, 'Saved narration');
  } catch {
    await clearPreparedAudio(key);
    return null;
  }
  return {
    audio: record.audio,
    timings: record.timings,
    duration: record.duration,
    timing: record.timing,
    model: record.model,
  };
}

export async function savePreparedAudio(key: string, result: NarrationAudio): Promise<void> {
  validateKey(key);
  validateMetadata(result, 'Prepared narration');
  const db = await openDatabase();
  const record: PreparedRecord = {
    key,
    schema: 1,
    savedAt: Date.now(),
    audio: result.audio,
    duration: result.duration,
    timing: result.timing,
    model: result.model,
    timings: result.timings.map((timing) => ({ ...timing })),
  };
  await new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    let request: IDBRequest | undefined;
    try {
      tx = db.transaction(STORE, 'readwrite');
    } catch (error) {
      reject(storageError(error, 'save'));
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(storageError(tx.error || request?.error, 'save'));
    tx.onabort = () => reject(storageError(tx.error || request?.error, 'save'));
    try {
      request = tx.objectStore(STORE).put(record);
    } catch (error) {
      try {
        tx.abort();
      } catch {}
      reject(storageError(error, 'save'));
    }
  });
}

export async function clearPreparedAudio(key: string): Promise<void> {
  validateKey(key);
  const db = await openDatabase();
  await new Promise<void>((resolve, reject) => {
    let tx: IDBTransaction;
    let request: IDBRequest | undefined;
    try {
      tx = db.transaction(STORE, 'readwrite');
    } catch (error) {
      reject(storageError(error, 'remove'));
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(storageError(tx.error || request?.error, 'remove'));
    tx.onabort = () => reject(storageError(tx.error || request?.error, 'remove'));
    try {
      request = tx.objectStore(STORE).delete(key);
    } catch (error) {
      try {
        tx.abort();
      } catch {}
      reject(storageError(error, 'remove'));
    }
  });
}

export interface PcmAudioInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  blockAlign: number;
  frames: number;
  dataBytes: number;
  duration: number;
}
interface ParsedWav extends PcmAudioInfo {
  ranges: { start: number; end: number }[];
}
const fourCC = (view: DataView, offset: number) =>
  String.fromCharCode(...Array.from({ length: 4 }, (_, i) => view.getUint8(offset + i)));

/** Parse headers only. PCM payload stays in immutable Blob slices, avoiding a decoded copy. */
async function parsePcmWav(audio: Blob): Promise<ParsedWav> {
  if (!(audio instanceof Blob) || audio.size < 12)
    throw new Error('The narration is not a complete PCM WAV file.');
  const header = new DataView(await audio.slice(0, 12).arrayBuffer());
  if (fourCC(header, 0) !== 'RIFF' || fourCC(header, 8) !== 'WAVE')
    throw new Error(
      'Prepared chapters require little-endian PCM WAV audio. Compressed audio, RF64, and RIFX are not supported.',
    );
  const riffEnd = header.getUint32(4, true) + 8;
  if (riffEnd !== audio.size || riffEnd < 12)
    throw new Error('The WAV RIFF length does not match the audio file.');
  let format: Omit<PcmAudioInfo, 'frames' | 'dataBytes' | 'duration'> | null = null;
  const ranges: { start: number; end: number }[] = [];
  let position = 12;
  let chunks = 0;
  while (position < riffEnd) {
    if (++chunks > 10000 || position + 8 > riffEnd)
      throw new Error('The WAV chunk table is malformed.');
    const chunk = new DataView(await audio.slice(position, position + 8).arrayBuffer());
    const name = fourCC(chunk, 0);
    const length = chunk.getUint32(4, true);
    const start = position + 8;
    const end = start + length;
    const paddedEnd = end + (length % 2);
    if (end > riffEnd || paddedEnd > riffEnd)
      throw new Error('A WAV chunk extends beyond the audio file.');
    if (name === 'fmt ') {
      if (format || length < 16)
        throw new Error('The WAV format chunk is missing data or duplicated.');
      const fmt = new DataView(
        await audio.slice(start, start + Math.min(length, 18)).arrayBuffer(),
      );
      if (fmt.getUint16(0, true) !== 1)
        throw new Error('Only uncompressed integer PCM WAV can be joined without conversion.');
      const channels = fmt.getUint16(2, true);
      const sampleRate = fmt.getUint32(4, true);
      const byteRate = fmt.getUint32(8, true);
      const blockAlign = fmt.getUint16(12, true);
      const bitsPerSample = fmt.getUint16(14, true);
      if (
        channels < 1 ||
        sampleRate < 1 ||
        ![8, 16, 24, 32].includes(bitsPerSample) ||
        blockAlign !== (channels * bitsPerSample) / 8 ||
        byteRate !== sampleRate * blockAlign
      )
        throw new Error('The WAV sample rate, channels, or PCM frame size is invalid.');
      if (length !== 16 && (length < 18 || 18 + fmt.getUint16(16, true) !== length))
        throw new Error('The WAV format extension has an invalid length.');
      format = { channels, sampleRate, blockAlign, bitsPerSample };
    } else if (name === 'data') {
      ranges.push({ start, end });
    }
    position = paddedEnd;
  }
  if (!format || !ranges.length)
    throw new Error('The WAV file is missing its PCM format or audio data chunk.');
  let dataBytes = 0;
  for (const range of ranges) {
    const length = range.end - range.start;
    if (length % format.blockAlign !== 0)
      throw new Error('The WAV data ends in an incomplete PCM sample frame.');
    dataBytes += length;
  }
  if (!dataBytes) throw new Error('The WAV file contains no audio samples.');
  const frames = dataBytes / format.blockAlign;
  return { ...format, dataBytes, frames, duration: frames / format.sampleRate, ranges };
}

export async function audioInfo(audio: Blob): Promise<PcmAudioInfo> {
  const { ranges: _ranges, ...info } = await parsePcmWav(audio);
  return info;
}

/** Inspect integer PCM directly without a second decoded whole-passage allocation. */
export async function inspectNarrationPcm(audio: Blob, sourceText: string, timings: WordTiming[]) {
  const info = await parsePcmWav(audio);
  const payload = new Blob(info.ranges.map((range) => audio.slice(range.start, range.end)));
  const data = new DataView(await payload.arrayBuffer());
  const bytes = info.bitsPerSample / 8;
  return inspectPcm(
    {
      ...info,
      sample(frame, channel) {
        const offset = frame * info.blockAlign + channel * bytes;
        switch (info.bitsPerSample) {
          case 8:
            return (data.getUint8(offset) - 128) / 128;
          case 16:
            return data.getInt16(offset, true) / 32768;
          case 24: {
            const integer =
              data.getUint8(offset) |
              (data.getUint8(offset + 1) << 8) |
              (data.getInt8(offset + 2) << 16);
            return integer / 8388608;
          }
          default:
            return data.getInt32(offset, true) / 2147483648;
        }
      },
    },
    sourceText,
    timings,
  );
}

/** Join original PCM frames with no resampling, trimming, time warping, or added silence. */
export async function combineNarrationParts(
  parts: { result: NarrationAudio; charOffset: number }[],
): Promise<NarrationAudio> {
  if (!parts.length) throw new Error('There are no narration passages to prepare.');
  if (parts.some(({ result }) => result.timing === 'verified-passage')) {
    // A verifier approved this exact clip. Keep its bytes and provenance intact;
    // joining clips would need an explicit collection, not invented boundaries.
    if (parts.length !== 1 || parts[0].charOffset !== 0)
      throw new Error('Verified passage audio must retain its complete original clip.');
    const result = parts[0].result;
    await validateVerifiedPassage(result);
    const info = await parsePcmWav(result.audio);
    if (Math.abs(info.duration - result.duration) > 1 / info.sampleRate)
      throw new Error('Verified passage duration does not match its audio.');
    return { ...result, duration: info.duration };
  }
  const parsed: ParsedWav[] = [];
  const audioSlices: Blob[] = [];
  const timings: WordTiming[] = [];
  let totalFrames = 0;
  let totalBytes = 0;
  let previousOffset = -1;
  let previousCharacterEnd = 0;
  let missingTiming = false;
  const modes = new Set<'model' | 'forced-alignment'>();
  const model = parts[0]?.result?.model;
  for (let i = 0; i < parts.length; i++) {
    const { result, charOffset } = parts[i];
    if (!Number.isSafeInteger(charOffset) || charOffset < 0 || charOffset < previousOffset)
      throw new Error(`Passage ${i + 1} has an invalid source-character offset.`);
    if (!result || typeof result.model !== 'string' || !result.model || result.model !== model)
      throw new Error('Prepare all passages with the same speech model before joining them.');
    if (!['model', 'forced-alignment', 'none'].includes(result.timing))
      throw new Error(`Passage ${i + 1} has an unknown timing method.`);
    const info = await parsePcmWav(result.audio);
    const first = parsed[0];
    if (
      first &&
      (first.sampleRate !== info.sampleRate ||
        first.channels !== info.channels ||
        first.bitsPerSample !== info.bitsPerSample ||
        first.blockAlign !== info.blockAlign)
    )
      throw new Error(
        'Narration passages have different PCM formats or sample rates. Regenerate the chapter with one voice; no automatic audio conversion was performed.',
      );
    validateTimings(result.timings, info.duration, `Passage ${i + 1}`);
    const secondsOffset = totalFrames / info.sampleRate;
    for (const item of result.timings) {
      const charStart = item.charStart + charOffset;
      const charEnd = item.charEnd + charOffset;
      if (
        !Number.isSafeInteger(charStart) ||
        !Number.isSafeInteger(charEnd) ||
        charStart < previousCharacterEnd
      )
        throw new Error(
          'Narration passages contain overlapping or invalid source-character ranges.',
        );
      timings.push({
        start: secondsOffset + item.start,
        end: secondsOffset + item.end,
        charStart,
        charEnd,
      });
      previousCharacterEnd = charEnd;
    }
    if (result.timing === 'none' || !result.timings.length) missingTiming = true;
    else if (result.timing === 'model' || result.timing === 'forced-alignment')
      modes.add(result.timing);
    for (const range of info.ranges) audioSlices.push(result.audio.slice(range.start, range.end));
    totalFrames += info.frames;
    totalBytes += info.dataBytes;
    previousOffset = charOffset;
    parsed.push(info);
  }
  if (!missingTiming && modes.size > 1)
    throw new Error(
      'Narration passages use different timing methods. Regenerate the chapter with one timing provider.',
    );
  const first = parsed[0];
  const padBytes = totalBytes % 2;
  if (!Number.isSafeInteger(totalBytes) || totalBytes + 36 + padBytes > UINT32_MAX)
    throw new Error('This chapter is too large for a standard WAV file. Prepare shorter sections.');
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeCC = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeCC(0, 'RIFF');
  view.setUint32(4, totalBytes + 36 + padBytes, true);
  writeCC(8, 'WAVE');
  writeCC(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, first.channels, true);
  view.setUint32(24, first.sampleRate, true);
  view.setUint32(28, first.sampleRate * first.blockAlign, true);
  view.setUint16(32, first.blockAlign, true);
  view.setUint16(34, first.bitsPerSample, true);
  writeCC(36, 'data');
  view.setUint32(40, totalBytes, true);
  const audio = new Blob([header, ...audioSlices, ...(padBytes ? [new Uint8Array(1)] : [])], {
    type: 'audio/wav',
  });
  const duration = totalFrames / first.sampleRate;
  validateTimings(timings, duration, 'Joined narration');
  return {
    audio,
    timings: missingTiming ? [] : timings,
    duration,
    timing: missingTiming ? 'none' : modes.has('forced-alignment') ? 'forced-alignment' : 'model',
    model,
  };
}
