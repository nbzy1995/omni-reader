import type { NarrationAudio, WordTiming, PassageFallback } from './types';
import { validPassageFallback, validateVerifiedPassage } from './verified-passage';
import { audioInfo, combineNarrationParts, inspectNarrationPcm } from './audio-cache';
import { AudioIntegrityError, assertPcmSpeech, inspectPcm } from './audio-integrity';
import { recordNarrationEvidence } from './playback-evidence';

const DATABASE = 'cadence-prepared-chunks-v1';
const CHAPTERS = 'chapters';
const CHUNKS = 'chunks';
const SCHEMA = 1;
let connection: Promise<IDBDatabase> | undefined;
let factory: IDBFactory | undefined;
export const PREPARED_SESSION_MAX_BYTES = 16 * 1024 * 1024;
const sessionParts = new Map<string, AudioRecord & { part: PreparedPart }>();
const sessionBases = new Map<string, PreparedChapter>();
const sessionProtection = new Map<object, { documentId: string; start: number; end: number }>();
let sessionBytes = 0;
let sessionRevision = 0;
export function preparedSessionRevision() {
  return sessionRevision;
}

export interface PreparedChapterIdentity {
  documentId: string;
  sectionId: string;
  sourceText: string;
  start: number;
  end: number;
  /** Includes actual model, voice, frontend, runtime and precision revisions. */
  synthesisIdentity: string;
}
export interface PreparedPart {
  key: string;
  start: number;
  end: number;
  charOffset: number;
  text: string;
  frames: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  bytes: number;
  sha256: string;
  duration: number;
  timings: WordTiming[];
  timing: 'model' | 'forced-alignment' | 'verified-passage';
  passageFallback?: PassageFallback;
  model: string;
  storage?: 'session';
}
export interface PreparedChapter extends PreparedChapterIdentity {
  key: string;
  schema: 1;
  parts: PreparedPart[];
  complete: boolean;
  savedAt: number;
  persisted?: boolean;
}
interface AudioRecord {
  key: string;
  chapterKey: string;
  audio: Blob;
}

const canceled = (signal?: AbortSignal) => signal?.throwIfAborted();
export class PreparedStorageError extends Error {
  readonly storageName: string;
  constructor(error: unknown) {
    const name =
      error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error';
    super(`Browser storage rejected this operation (${name}).`, { cause: error });
    this.name = 'PreparedStorageError';
    this.storageName = name;
  }
}
function storageError(error: unknown): Error {
  if (error instanceof PreparedStorageError) return error;
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  if (name === 'AbortError') return error as Error;
  if (
    ['QuotaExceededError', 'SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(name)
  )
    return new PreparedStorageError(error);
  return new Error(
    `Could not save or read prepared audio. ${error instanceof Error ? error.message : String(error || '')}`.trim(),
    { cause: error },
  );
}
function canUseSession(error: unknown): error is PreparedStorageError {
  return error instanceof PreparedStorageError;
}
function reportStorageFailure(operation: string, error: PreparedStorageError, bytes = 0) {
  if (process.env.NODE_ENV === 'development')
    console.warn(
      '[Cadence audio storage] ' +
        JSON.stringify({
          operation,
          name: error.storageName,
          message: error.message,
          cause:
            error.cause && typeof error.cause === 'object' && 'message' in error.cause
              ? String(error.cause.message)
              : undefined,
          bytes,
        }),
    );
}
/** Only transient audio is evictable. Existing persisted user audio is untouched. */
export function protectPreparedSessionRange(
  owner: object,
  documentId?: string,
  start = 0,
  end = 0,
) {
  if (!documentId || end <= start) sessionProtection.delete(owner);
  else sessionProtection.set(owner, { documentId, start, end });
}
export function preparedSessionUsage() {
  return {
    bytes: sessionBytes,
    limit: PREPARED_SESSION_MAX_BYTES,
    passages: sessionParts.size,
    chapters: sessionBases.size,
  };
}
function forgetSessionPart(key: string) {
  const old = sessionParts.get(key);
  if (old) {
    sessionRevision++;
    sessionBytes -= old.audio.size;
    sessionParts.delete(key);
    if (![...sessionParts.values()].some((record) => record.chapterKey === old.chapterKey))
      sessionBases.delete(old.chapterKey);
  }
}
export function refreshPreparedChapter(chapter: PreparedChapter): PreparedChapter {
  const durable = chapter.parts.filter((part) => part.storage !== 'session');
  const transient = [...sessionParts.values()]
    .filter(
      (record) =>
        record.chapterKey === chapter.key &&
        !durable.some((part) => part.start < record.part.end && record.part.start < part.end),
    )
    .map((record) => record.part);
  const parts = [...durable, ...transient].sort((a, b) => a.start - b.start);
  return {
    ...chapter,
    parts,
    complete: complete(parts, chapter.start, chapter.end),
    persisted: parts.every((part) => part.storage !== 'session'),
  };
}
function saveSessionPart(
  chapter: PreparedChapter,
  part: PreparedPart,
  audio: Blob,
): PreparedChapter {
  if (audio.size > PREPARED_SESSION_MAX_BYTES)
    throw new Error('This passage exceeds the 16 MiB session audio buffer.');
  const protectedPart = (record: AudioRecord & { part: PreparedPart }) => {
    const documentId = sessionBases.get(record.chapterKey)?.documentId;
    return [...sessionProtection.values()].some(
      (range) =>
        range.documentId === documentId &&
        record.part.start < range.end &&
        range.start < record.part.end,
    );
  };
  const evictable = [...sessionParts.values()].filter(
    (record) => record.key !== part.key && !protectedPart(record),
  );
  let available =
    PREPARED_SESSION_MAX_BYTES - sessionBytes + (sessionParts.get(part.key)?.audio.size ?? 0);
  const remove: string[] = [];
  for (const record of evictable) {
    if (available >= audio.size) break;
    available += record.audio.size;
    remove.push(record.key);
  }
  if (available < audio.size)
    throw new Error(
      'The 16 MiB session audio buffer is full. Browser storage is unavailable. Play the prepared portion, or free site storage and retry; existing audio was kept.',
    );
  for (const key of remove) forgetSessionPart(key);
  forgetSessionPart(part.key);
  const durable = chapter.parts.filter((item) => item.storage !== 'session');
  sessionBases.set(chapter.key, {
    ...chapter,
    parts: durable,
    complete: complete(durable, chapter.start, chapter.end),
    persisted: true,
  });
  const transient = { ...part, storage: 'session' as const };
  sessionParts.set(part.key, { key: part.key, chapterKey: chapter.key, part: transient, audio });
  sessionRevision++;
  sessionBytes += audio.size;
  return refreshPreparedChapter(chapter);
}

async function database(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined')
    throw new PreparedStorageError(
      new DOMException('IndexedDB is unavailable.', 'NotSupportedError'),
    );
  if (factory !== indexedDB) {
    if (connection) void connection.then((db) => db.close()).catch(() => {});
    connection = undefined;
    factory = indexedDB;
  }
  if (!connection) {
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DATABASE, 1);
      } catch (error) {
        reject(storageError(error));
        return;
      }
      request.onupgradeneeded = () => {
        for (const name of [CHAPTERS, CHUNKS])
          if (!request.result.objectStoreNames.contains(name))
            request.result.createObjectStore(name, { keyPath: 'key' });
      };
      let settled = false;
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (connection === opening) connection = undefined;
        };
        resolve(db);
      };
      request.onerror = () => {
        settled = true;
        reject(storageError(request.error));
      };
      request.onblocked = () => {
        settled = true;
        reject(
          new Error('Close another Omni Reader tab to finish opening prepared audio storage.'),
        );
      };
    });
    connection = opening;
    void opening.catch(() => {
      if (connection === opening) connection = undefined;
    });
  }
  return connection;
}

async function transaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  action: (tx: IDBTransaction, result: (value: T) => void, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<T> {
  canceled(signal);
  const db = await database();
  canceled(signal);
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(stores, mode);
    } catch (error) {
      reject(storageError(error));
      return;
    }
    let value: T, requestError: unknown;
    const abort = () => {
      try {
        tx.abort();
      } catch {}
    };
    signal?.addEventListener('abort', abort, { once: true });
    const clean = () => signal?.removeEventListener('abort', abort);
    tx.oncomplete = () => {
      clean();
      if (signal?.aborted) reject(signal.reason);
      else if (requestError) reject(storageError(requestError));
      else resolve(value);
    };
    tx.onerror = (event) => {
      requestError = (event.target as IDBRequest | null)?.error ?? tx.error;
    };
    tx.onabort = () => {
      clean();
      reject(signal?.aborted ? signal.reason : storageError(tx.error ?? requestError));
    };
    const fail = (error: unknown) => {
      clean();
      try {
        tx.abort();
      } catch {}
      reject(storageError(error));
    };
    try {
      action(
        tx,
        (next) => {
          value = next;
        },
        fail,
      );
    } catch (error) {
      fail(error);
    }
  });
}

async function digest(bytes: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) throw new Error('Prepared audio needs HTTPS or localhost.');
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
export async function preparedChapterKey(identity: PreparedChapterIdentity): Promise<string> {
  if (
    ![
      identity.documentId,
      identity.sectionId,
      identity.sourceText,
      identity.synthesisIdentity,
    ].every((value) => typeof value === 'string') ||
    !identity.synthesisIdentity ||
    !Number.isSafeInteger(identity.start) ||
    !Number.isSafeInteger(identity.end) ||
    identity.start < 0 ||
    identity.end <= identity.start
  ) {
    throw new Error('The chapter needs a complete source and model identity.');
  }
  return `chapter:${await digest(new TextEncoder().encode(JSON.stringify(['cadence-prepared-chunks-v1', identity.documentId, identity.sectionId, identity.sourceText, identity.start, identity.end, identity.synthesisIdentity])).buffer)}`;
}

function complete(parts: PreparedPart[], start: number, end: number): boolean {
  let position = start;
  for (const part of parts) {
    if (part.start !== position || part.end <= part.start) return false;
    position = part.end;
  }
  return position === end;
}
function validPart(part: PreparedPart, chapter: PreparedChapter): boolean {
  if (
    !part ||
    typeof part.key !== 'string' ||
    !Number.isSafeInteger(part.start) ||
    !Number.isSafeInteger(part.end) ||
    part.start < chapter.start ||
    part.end > chapter.end ||
    part.end <= part.start ||
    !Number.isSafeInteger(part.charOffset) ||
    part.charOffset < 0 ||
    typeof part.text !== 'string' ||
    chapter.sourceText.slice(part.charOffset, part.charOffset + part.text.length) !== part.text ||
    !Number.isSafeInteger(part.frames) ||
    part.frames <= 0 ||
    !Number.isSafeInteger(part.sampleRate) ||
    part.sampleRate <= 0 ||
    part.duration !== part.frames / part.sampleRate ||
    !Number.isFinite(part.duration) ||
    part.duration <= 0 ||
    !['model', 'forced-alignment', 'verified-passage'].includes(part.timing) ||
    typeof part.model !== 'string' ||
    !part.model ||
    !Array.isArray(part.timings) ||
    (part.timing !== 'verified-passage' && !part.timings.length) ||
    typeof part.sha256 !== 'string' ||
    part.sha256.length !== 64
  )
    return false;
  if (part.timing === 'verified-passage')
    return (
      !part.timings.length &&
      validPassageFallback(part.passageFallback, part.text.length) &&
      part.passageFallback.verification.audioSha256 === part.sha256
    );
  let lastTime = -1,
    lastEnd = 0;
  if (
    !part.timings.every((t) => {
      if (!t || typeof t !== 'object') return false;
      const valid =
        Number.isFinite(t.start) &&
        Number.isFinite(t.end) &&
        t.start >= 0 &&
        t.end >= t.start &&
        t.end <= part.duration + 1e-8 &&
        t.start >= lastTime &&
        Number.isSafeInteger(t.charStart) &&
        Number.isSafeInteger(t.charEnd) &&
        t.charStart >= lastEnd &&
        t.charEnd > t.charStart &&
        t.charEnd <= part.text.length;
      lastTime = t.start;
      lastEnd = t.charEnd;
      return valid;
    })
  )
    return false;
  // Persisted metadata is untrusted too: a valid WAV/hash does not prove its
  // saved alignment still covers every spoken source character. Allow layout
  // and punctuation gaps, but never mark a dropped letter/number as complete.
  let timingIndex = 0;
  for (const match of part.text.matchAll(/[\p{L}\p{N}]/gu)) {
    const start = match.index!,
      end = start + match[0].length;
    while (timingIndex < part.timings.length && part.timings[timingIndex].charEnd <= start)
      timingIndex++;
    const timing = part.timings[timingIndex];
    if (!timing || timing.charStart > start || timing.charEnd < end) return false;
  }
  return true;
}
function validChapter(value: PreparedChapter, key: string): boolean {
  if (
    !value ||
    value.schema !== SCHEMA ||
    value.key !== key ||
    typeof value.sourceText !== 'string' ||
    typeof value.synthesisIdentity !== 'string' ||
    !Number.isSafeInteger(value.start) ||
    !Number.isSafeInteger(value.end) ||
    value.end <= value.start ||
    !Array.isArray(value.parts)
  )
    return false;
  let end = value.start;
  for (const part of value.parts) {
    if (!validPart(part, value) || part.start < end) return false;
    end = part.end;
  }
  return value.complete === complete(value.parts, value.start, value.end);
}

export async function readPreparedChapter(
  key: string,
  signal?: AbortSignal,
): Promise<PreparedChapter | null> {
  let chapter: PreparedChapter | undefined;
  try {
    chapter = await transaction<PreparedChapter | undefined>(
      [CHAPTERS],
      'readonly',
      (tx, done) => {
        const request = tx.objectStore(CHAPTERS).get(key);
        request.onsuccess = () => done(request.result);
      },
      signal,
    );
  } catch (error) {
    canceled(signal);
    if (!canUseSession(error)) throw error;
    reportStorageFailure('read chapter', error);
    chapter = sessionBases.get(key);
  }
  if (!chapter && [...sessionParts.values()].some((record) => record.chapterKey === key)) {
    const base = sessionBases.get(key);
    if (base) chapter = { ...base, parts: [], complete: false };
  }
  if (!chapter) return null;
  if (!validChapter(chapter, key))
    throw new Error(
      'Saved chapter metadata is damaged. Remove its prepared audio and prepare it again.',
    );
  if ([...sessionParts.values()].some((record) => record.chapterKey === key))
    sessionBases.set(key, chapter);
  return refreshPreparedChapter(chapter);
}

/** Opening metadata is read-only. The first audio and manifest are committed
 * together, so unavailable writes cannot prevent an initial synthesis. */
export async function openPreparedChapter(
  identity: PreparedChapterIdentity,
  signal?: AbortSignal,
): Promise<PreparedChapter> {
  const key = await preparedChapterKey(identity);
  canceled(signal);
  const existing = await readPreparedChapter(key, signal);
  if (existing) return existing;
  const chapter: PreparedChapter = {
    ...identity,
    key,
    schema: SCHEMA,
    parts: [],
    complete: false,
    savedAt: Date.now(),
    persisted: false,
  };
  return chapter;
}

export interface PreparedPassageInput {
  start: number;
  end: number;
  charOffset: number;
  text: string;
  wordOffsets: { start: number; end: number }[];
  result: NarrationAudio;
}

/** Validate source/audio identically for stored passages and exact-source seek overlays. */
export async function validatePreparedPassage(input: PreparedPassageInput, signal?: AbortSignal) {
  canceled(signal);
  if (!/[\p{L}\p{N}]/u.test(input.text))
    throw new Error(
      'This passage contains no spoken words. Select adjacent text to read its punctuation in context.',
    );
  if (input.result.timing === 'verified-passage')
    await validateVerifiedPassage(input.result, input.text);
  else if (
    !['model', 'forced-alignment'].includes(input.result.timing) ||
    !input.result.timings.length
  )
    throw new Error(
      'This voice did not return word timings. Choose a timing-capable voice to prepare synchronized audio.',
    );
  if (input.result.pcm) {
    const pcm = inspectPcm(
      {
        frames: input.result.pcm.length,
        channels: 1,
        sampleRate: input.result.sampleRate ?? 0,
        sample: (frame) => input.result.pcm![frame],
      },
      input.text,
      input.result.timings,
    );
    recordNarrationEvidence(
      {
        stage: 'generation-pcm',
        sourceText: input.text,
        sourceStart: input.start,
        sourceEnd: input.end,
        model: input.result.model,
        timing: input.result.timing,
        timings: input.result.timings,
        pcm,
      },
      input.result.audio,
    );
    assertPcmSpeech(pcm, input.text);
  }
  // Canonicalize headers only. Original PCM frames and durations are untouched.
  const normalized = await combineNarrationParts([{ result: input.result, charOffset: 0 }]);
  canceled(signal);
  const info = await audioInfo(normalized.audio);
  canceled(signal);
  if (info.duration > 90 || normalized.audio.size > 16 * 1024 * 1024)
    throw new Error(
      'A prepared passage exceeds the bounded audio limit. Split it into a shorter phrase.',
    );
  for (const word of normalized.timing === 'verified-passage' ? [] : input.wordOffsets) {
    for (const match of input.text.slice(word.start, word.end).matchAll(/[\p{L}\p{N}]/gu)) {
      const position = word.start + match.index!;
      if (
        !normalized.timings.some(
          (timing) =>
            timing.charStart <= position &&
            timing.charEnd >= position + match[0].length &&
            timing.end > timing.start,
        )
      )
        throw new Error(
          'The voice omitted source characters from its word timings. No incomplete chapter was marked ready.',
        );
    }
  }
  const pcm = await inspectNarrationPcm(normalized.audio, input.text, normalized.timings);
  recordNarrationEvidence(
    {
      stage: 'canonical-wav',
      sourceText: input.text,
      sourceStart: input.start,
      sourceEnd: input.end,
      model: normalized.model,
      timing: normalized.timing,
      timings: normalized.timings,
      pcm,
    },
    normalized.audio,
  );
  assertPcmSpeech(pcm, input.text);
  canceled(signal);
  const sha256 = await digest(await normalized.audio.arrayBuffer());
  canceled(signal);
  return { normalized, info, sha256 };
}

/** Commit one bounded passage and its manifest reference in the same transaction.
 * No decoded PCM, model weights or whole-book Blob is retained by this store. */
export async function commitPreparedPart(
  chapter: PreparedChapter,
  input: {
    start: number;
    end: number;
    charOffset: number;
    text: string;
    wordOffsets: { start: number; end: number }[];
    result: NarrationAudio;
  },
  signal?: AbortSignal,
): Promise<PreparedChapter> {
  const { normalized, info, sha256 } = await validatePreparedPassage(input, signal);
  const part: PreparedPart = {
    key: `${chapter.key}:${input.start}:${input.end}`,
    start: input.start,
    end: input.end,
    charOffset: input.charOffset,
    text: input.text,
    frames: info.frames,
    sampleRate: info.sampleRate,
    channels: info.channels,
    bitsPerSample: info.bitsPerSample,
    bytes: normalized.audio.size,
    sha256,
    duration: info.duration,
    timings: normalized.timings,
    timing: normalized.timing as PreparedPart['timing'],
    model: normalized.model,
    ...(normalized.passageFallback ? { passageFallback: normalized.passageFallback } : {}),
  };
  if (!validPart(part, chapter))
    throw new Error('Prepared audio does not match the exact chapter source.');
  try {
    const stored = await transaction<PreparedChapter>(
      [CHAPTERS, CHUNKS],
      'readwrite',
      (tx, done, fail) => {
        const chapters = tx.objectStore(CHAPTERS);
        const request = chapters.get(chapter.key);
        request.onsuccess = () => {
          try {
            const current = (request.result as PreparedChapter | undefined) ?? {
              ...chapter,
              parts: [],
              complete: false,
              persisted: true,
            };
            if (!validChapter(current, chapter.key)) {
              tx.abort();
              return;
            }
            const identical = current.parts.find(
              (old) => old.start === part.start && old.end === part.end,
            );
            if (identical) {
              done(current);
              return;
            } // A simultaneous tab already committed this immutable interval.
            if (current.parts.some((old) => part.start < old.end && old.start < part.end)) {
              tx.abort();
              return;
            }
            const parts = [...current.parts, part].sort((a, b) => a.start - b.start);
            const next = {
              ...current,
              parts,
              complete: complete(parts, current.start, current.end),
              savedAt: Date.now(),
              persisted: true,
            };
            tx.objectStore(CHUNKS).add({
              key: part.key,
              chapterKey: current.key,
              audio: normalized.audio,
            } satisfies AudioRecord);
            chapters.put(next);
            done(next);
          } catch (error) {
            fail(error);
          }
        };
      },
      signal,
    );
    canceled(signal);
    forgetSessionPart(part.key);
    if ([...sessionParts.values()].some((record) => record.chapterKey === chapter.key))
      sessionBases.set(chapter.key, stored);
    return refreshPreparedChapter(stored);
  } catch (error) {
    canceled(signal);
    if (!canUseSession(error)) throw error;
    reportStorageFailure('commit audio', error, normalized.audio.size);
    return saveSessionPart(refreshPreparedChapter(chapter), part, normalized.audio);
  }
}

export async function readPreparedPart(
  chapter: PreparedChapter,
  part: PreparedPart,
  signal?: AbortSignal,
  verifyPayload = false,
): Promise<NarrationAudio> {
  if (!validPart(part, chapter)) throw new Error('Prepared passage metadata is invalid.');
  let record: AudioRecord | undefined;
  if (part.storage === 'session') {
    const transient = sessionParts.get(part.key);
    if (transient) {
      sessionParts.delete(part.key);
      sessionParts.set(part.key, transient);
      record = transient;
    }
  } else {
    record = await transaction<AudioRecord | undefined>(
      [CHUNKS],
      'readonly',
      (tx, done) => {
        const request = tx.objectStore(CHUNKS).get(part.key);
        request.onsuccess = () => done(request.result);
      },
      signal,
    );
  }
  if (
    !record ||
    record.chapterKey !== chapter.key ||
    !(record.audio instanceof Blob) ||
    record.audio.size !== part.bytes
  )
    throw new Error('A saved passage is missing. Prepare this chapter again before playing.');
  const info = await audioInfo(record.audio);
  canceled(signal);
  if (
    info.frames !== part.frames ||
    info.sampleRate !== part.sampleRate ||
    info.channels !== part.channels ||
    info.bitsPerSample !== part.bitsPerSample
  )
    throw new Error('A saved passage has changed. Prepare this chapter again before playing.');
  if (verifyPayload && (await digest(await record.audio.arrayBuffer())) !== part.sha256)
    throw new Error(
      'A saved passage failed its audio integrity check. Prepare this chapter again.',
    );
  if (part.timing === 'verified-passage')
    await validateVerifiedPassage({ ...part, audio: record.audio }, part.text);
  if (verifyPayload) {
    const pcm = await inspectNarrationPcm(record.audio, part.text, part.timings);
    recordNarrationEvidence(
      {
        stage: 'saved-wav',
        sourceText: part.text,
        sourceStart: part.start,
        sourceEnd: part.end,
        model: part.model,
        timing: part.timing,
        timings: part.timings,
        pcm,
      },
      record.audio,
    );
    assertPcmSpeech(pcm, part.text);
  }
  canceled(signal);
  return {
    audio: record.audio,
    timings: part.timings,
    duration: part.duration,
    timing: part.timing,
    model: part.model,
    ...(part.passageFallback ? { passageFallback: part.passageFallback } : {}),
  };
}

function partFingerprint(part: PreparedPart) {
  return JSON.stringify([
    part.key,
    part.start,
    part.end,
    part.charOffset,
    part.text,
    part.frames,
    part.sampleRate,
    part.channels,
    part.bitsPerSample,
    part.bytes,
    part.sha256,
    part.duration,
    part.timing,
    part.model,
    part.storage,
    part.passageFallback,
    part.timings.map((timing) => [timing.start, timing.end, timing.charStart, timing.charEnd]),
  ]);
}

async function discardPart(
  chapter: PreparedChapter,
  expected: PreparedPart,
  signal?: AbortSignal,
): Promise<{ chapter: PreparedChapter; discarded: boolean }> {
  const fingerprint = partFingerprint(expected);
  if (expected.storage === 'session') {
    const current = sessionParts.get(expected.key)?.part;
    const discarded = !!current && partFingerprint(current) === fingerprint;
    if (discarded) forgetSessionPart(expected.key);
    return { chapter: refreshPreparedChapter(chapter), discarded };
  }
  return transaction<{ chapter: PreparedChapter; discarded: boolean }>(
    [CHAPTERS, CHUNKS],
    'readwrite',
    (tx, done, fail) => {
      const chapters = tx.objectStore(CHAPTERS);
      const request = chapters.get(chapter.key);
      request.onsuccess = () => {
        const current = request.result as PreparedChapter | undefined;
        // Another tab can remove the chapter while the payload check awaits.
        if (!current) {
          done({
            chapter: { ...chapter, parts: [], complete: false, persisted: true },
            discarded: false,
          });
          return;
        }
        if (!validChapter(current, chapter.key)) {
          fail(
            new Error(
              'Saved chapter metadata changed during audio repair. Retry from this source position.',
            ),
          );
          return;
        }
        const observed = current.parts.find((part) => part.key === expected.key);
        // The interval key is deterministic and reused by regeneration. Delete
        // only the exact payload/metadata that this validator inspected.
        if (!observed || partFingerprint(observed) !== fingerprint) {
          done({ chapter: current, discarded: false });
          return;
        }
        const parts = current.parts.filter((part) => part.key !== expected.key);
        const next = {
          ...current,
          parts,
          complete: complete(parts, current.start, current.end),
          savedAt: Date.now(),
          persisted: true,
        };
        tx.objectStore(CHUNKS).delete(expected.key);
        chapters.put(next);
        done({ chapter: next, discarded: true });
      };
    },
    signal,
  );
}

/** Validate one compact stored passage at a time before a chapter can play.
 * Damaged/missing intervals become resumable gaps, never optimistic Ready. */
export async function validatePreparedChapter(
  chapter: PreparedChapter,
  signal?: AbortSignal,
  onInvalid?: (part: PreparedPart, error: unknown) => void,
): Promise<PreparedChapter> {
  chapter = refreshPreparedChapter(chapter);
  const pending = chapter.parts.slice();
  let replacements = 0;
  for (let index = 0; index < pending.length; index++) {
    const part = pending[index];
    try {
      await readPreparedPart(chapter, part, signal, true);
    } catch (error) {
      canceled(signal);
      if (
        !(error instanceof AudioIntegrityError) &&
        !/saved passage|integrity check/i.test(
          error instanceof Error ? error.message : String(error),
        )
      )
        throw error;
      const repaired = await discardPart(chapter, part, signal);
      chapter = repaired.chapter;
      if (repaired.discarded) onInvalid?.(part, error);
      else {
        const replacement = chapter.parts.find((item) => item.key === part.key);
        if (replacement && partFingerprint(replacement) !== partFingerprint(part)) {
          if (++replacements > 8)
            throw new Error(
              'Saved audio is changing during validation. Retry from this source position.',
            );
          pending.push(replacement);
        }
      }
    }
  }
  return chapter;
}

export async function removePreparedChapter(key: string, signal?: AbortSignal): Promise<void> {
  canceled(signal);
  for (const record of sessionParts.values())
    if (record.chapterKey === key) forgetSessionPart(record.key);
  sessionBases.delete(key);
  await transaction<void>(
    [CHAPTERS, CHUNKS],
    'readwrite',
    (tx, done) => {
      const chapters = tx.objectStore(CHAPTERS);
      const request = chapters.get(key);
      request.onsuccess = () => {
        const chapter = request.result as PreparedChapter | undefined;
        for (const part of chapter?.parts || []) tx.objectStore(CHUNKS).delete(part.key);
        chapters.delete(key);
        done();
      };
    },
    signal,
  );
}

/** Removal uses the book identity only; damaged metadata cannot make a book's
 * audio undeletable, and another book's records are never removed. */
export async function removePreparedDocument(
  documentId: string,
  signal?: AbortSignal,
): Promise<void> {
  canceled(signal);
  for (const [key, chapter] of sessionBases)
    if (chapter.documentId === documentId) {
      for (const record of sessionParts.values())
        if (record.chapterKey === key) forgetSessionPart(record.key);
      sessionBases.delete(key);
    }
  await transaction<void>(
    [CHAPTERS, CHUNKS],
    'readwrite',
    (tx, done) => {
      const keys = new Set<string>();
      const chapters = tx.objectStore(CHAPTERS).openCursor();
      chapters.onsuccess = () => {
        const cursor = chapters.result;
        if (cursor) {
          if (cursor.value?.documentId === documentId) {
            keys.add(String(cursor.primaryKey));
            cursor.delete();
          }
          cursor.continue();
          return;
        }
        const chunks = tx.objectStore(CHUNKS).openCursor();
        chunks.onsuccess = () => {
          const cursor = chunks.result;
          if (!cursor) {
            done();
            return;
          }
          if (keys.has(cursor.value?.chapterKey)) cursor.delete();
          cursor.continue();
        };
      };
    },
    signal,
  );
}
