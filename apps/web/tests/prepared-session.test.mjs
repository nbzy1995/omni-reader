/** Actual IndexedDB transactions with injected storage failures; PCM is controlled. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory, IDBDatabase, IDBObjectStore } from 'fake-indexeddb';
import {
  openPreparedChapter,
  readPreparedChapter,
  commitPreparedPart,
  readPreparedPart,
  refreshPreparedChapter,
  protectPreparedSessionRange,
  preparedSessionUsage,
  PREPARED_SESSION_MAX_BYTES,
  removePreparedDocument,
} from '../lib/reader/prepared-audio.ts';

globalThis.indexedDB = new IDBFactory();
let sequence = 0;
const revision = 'controlled-session-fixture-v1';
const quota = () => new DOMException('Injected native quota rejection.', 'QuotaExceededError');
function fixture(t, text = 'Alpha beta.') {
  const documentId = `session-storage-${++sequence}`;
  let reset = () => {};
  t.after(async () => {
    reset();
    await removePreparedDocument(documentId);
  });
  return {
    identity: {
      documentId,
      sectionId: 'first',
      sourceText: text,
      start: 0,
      end: [...text.matchAll(/\S+/g)].length,
      synthesisIdentity: revision,
    },
    writesFail() {
      const original = IDBDatabase.prototype.transaction;
      IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
        if (mode === 'readwrite') throw quota();
        return original.call(this, stores, mode, ...args);
      };
      reset = () => {
        IDBDatabase.prototype.transaction = original;
      };
      return reset;
    },
  };
}
function input(chapter, start = 0, end = chapter.end, duration = 1, rate = 8000) {
  const words = [...chapter.sourceText.matchAll(/\S+/g)];
  const offset = words[start].index;
  const text = chapter.sourceText
    .slice(offset, end === chapter.end ? chapter.sourceText.length : words[end].index)
    .trimEnd();
  const local = [...text.matchAll(/\S+/g)],
    lexical = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  const frames = Math.round(duration * rate),
    bytes = new Uint8Array(44 + frames * 2),
    view = new DataView(bytes.buffer);
  for (const [at, label] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ])
    for (let i = 0; i < label.length; i++) bytes[at + i] = label.charCodeAt(i);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 2, true);
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 1200, true);
  return {
    start,
    end,
    charOffset: offset,
    text,
    wordOffsets: local.map((word) => ({ start: word.index, end: word.index + word[0].length })),
    result: {
      audio: new Blob([bytes], { type: 'audio/wav' }),
      duration,
      timing: 'model',
      model: 'fixed-fixture',
      timings: lexical.map((word, i) => ({
        start: (i * duration) / lexical.length,
        end: ((i + 1) * duration) / lexical.length,
        charStart: word.index,
        charEnd: word.index + word[0].length,
      })),
    },
  };
}

await test('opening a new chapter is read-only; quota rejection falls back only after actual audio exists', async (t) => {
  const f = fixture(t);
  f.writesFail();
  const chapter = await openPreparedChapter(f.identity);
  assert.equal(chapter.parts.length, 0);
  const saved = await commitPreparedPart(chapter, input(chapter));
  assert.equal(saved.complete, true);
  assert.equal(saved.persisted, false);
  assert.equal(saved.parts[0].storage, 'session');
  assert.equal((await readPreparedPart(saved, saved.parts[0], undefined, true)).duration, 1);
  const read = await readPreparedChapter(saved.key);
  assert.equal(read.complete, true);
  assert.equal(read.persisted, false);
  const fresh = await import('../lib/reader/prepared-audio.ts?reload-only-transient');
  assert.equal(
    await fresh.readPreparedChapter(saved.key),
    null,
    'a new session cannot claim transient audio persisted',
  );
});

await test('a quota rejection at Blob insertion leaves no durable manifest pointing to transient audio', async (t) => {
  const f = fixture(t),
    chapter = await openPreparedChapter(f.identity),
    original = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function (...args) {
    if (this.name === 'chunks') throw quota();
    return original.apply(this, args);
  };
  let saved;
  try {
    saved = await commitPreparedPart(chapter, input(chapter));
  } finally {
    IDBObjectStore.prototype.add = original;
  }
  assert.equal(saved.complete, true);
  assert.equal(saved.persisted, false);
  const fresh = await import('../lib/reader/prepared-audio.ts?reload-atomic-failure');
  assert.equal(
    await fresh.readPreparedChapter(saved.key),
    null,
    'the failed transaction did not publish a manifest',
  );
});

await test('mixed transient and durable passages merge in memory but only durable references reach IndexedDB', async (t) => {
  const f = fixture(t),
    chapter = await openPreparedChapter(f.identity),
    restore = f.writesFail();
  const first = await commitPreparedPart(chapter, input(chapter, 0, 1));
  restore();
  const mixed = await commitPreparedPart(first, input(chapter, 1, 2));
  assert.equal(mixed.complete, true);
  assert.equal(mixed.persisted, false);
  assert.equal(mixed.parts.length, 2);
  const fresh = await import('../lib/reader/prepared-audio.ts?reload-mixed-storage');
  const durable = await fresh.readPreparedChapter(chapter.key);
  assert.equal(durable.complete, false);
  assert.equal(durable.parts.length, 1);
  assert.equal(durable.parts[0].start, 1);
  assert.equal(durable.parts[0].storage, undefined);
});

await test('session audio is globally bounded and eviction immediately revokes an old complete snapshot', async (t) => {
  const a = fixture(t, 'Alpha'),
    b = fixture(t, 'Beta');
  const ca = await openPreparedChapter(a.identity),
    cb = await openPreparedChapter(b.identity),
    restore = a.writesFail();
  const first = await commitPreparedPart(ca, input(ca, 0, 1, 88, 48000));
  const second = await commitPreparedPart(cb, input(cb, 0, 1, 88, 48000));
  assert.ok(preparedSessionUsage().bytes <= PREPARED_SESSION_MAX_BYTES);
  assert.equal(refreshPreparedChapter(first).complete, false);
  assert.equal(refreshPreparedChapter(first).parts.length, 0);
  assert.equal(refreshPreparedChapter(second).complete, true);
  restore();
});

await test('new preparation cannot evict a protected playing unit when the session buffer fills', async (t) => {
  const a = fixture(t, 'Alpha'),
    b = fixture(t, 'Beta');
  const ca = await openPreparedChapter(a.identity),
    cb = await openPreparedChapter(b.identity),
    restore = a.writesFail(),
    owner = {};
  const first = await commitPreparedPart(ca, input(ca, 0, 1, 88, 48000));
  protectPreparedSessionRange(owner, ca.documentId, 0, 1);
  try {
    await assert.rejects(
      commitPreparedPart(cb, input(cb, 0, 1, 88, 48000)),
      /16 MiB session audio buffer is full/,
    );
    assert.equal(refreshPreparedChapter(first).complete, true);
    assert.equal((await readPreparedPart(first, first.parts[0])).duration, 88);
    assert.ok(preparedSessionUsage().bytes <= PREPARED_SESSION_MAX_BYTES);
  } finally {
    protectPreparedSessionRange(owner);
    restore();
  }
});

await test('validation failures and cancellation never become successful session fallback', async (t) => {
  const f = fixture(t),
    chapter = await openPreparedChapter(f.identity),
    restore = f.writesFail(),
    before = preparedSessionUsage().bytes;
  const invalid = input(chapter);
  invalid.result.timings = invalid.result.timings.slice(1);
  await assert.rejects(commitPreparedPart(chapter, invalid), /omitted source characters/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(commitPreparedPart(chapter, input(chapter), controller.signal), {
    name: 'AbortError',
  });
  assert.equal(preparedSessionUsage().bytes, before);
  restore();
});

await test('opening and reading purely durable chapters does not retain global session metadata', async (t) => {
  const f = fixture(t),
    before = preparedSessionUsage().chapters;
  const empty = await openPreparedChapter(f.identity);
  assert.equal(preparedSessionUsage().chapters, before, 'empty opens keep no session base');
  const stored = await commitPreparedPart(empty, input(empty));
  assert.equal(stored.persisted, true);
  await readPreparedChapter(stored.key);
  assert.equal(
    preparedSessionUsage().chapters,
    before,
    'durable metadata stays owned by the active reader or IndexedDB',
  );
});
