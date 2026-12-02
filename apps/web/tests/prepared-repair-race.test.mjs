/** Controlled storage/digest interleavings; constant PCM fixtures are not audible-speech evidence. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import {
  openPreparedChapter,
  commitPreparedPart,
  readPreparedChapter,
  readPreparedPart,
  validatePreparedChapter,
  removePreparedChapter,
} from '../lib/reader/prepared-audio.ts';

const defer = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function corruptLegacyFixture(t, id) {
  const previousFactory = globalThis.indexedDB;
  globalThis.indexedDB = new IDBFactory();
  t.after(() => {
    globalThis.indexedDB = previousFactory;
  });
  const text = 'Alpha beta gamma';
  const frames = 800,
    sampleRate = 8000;
  const bytes = new Uint8Array(44 + frames * 2),
    view = new DataView(bytes.buffer);
  for (const [at, value] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ])
    for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 2, true);
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 2000, true);
  const words = [...text.matchAll(/\S+/gu)];
  const input = {
    start: 0,
    end: words.length,
    charOffset: 0,
    text,
    wordOffsets: words.map((match) => ({ start: match.index, end: match.index + match[0].length })),
    result: {
      audio: new Blob([bytes], { type: 'audio/wav' }),
      duration: 0.1,
      model: 'fixture',
      timing: 'model',
      timings: words.map((match, i) => ({
        start: (i * 0.1) / words.length,
        end: ((i + 1) * 0.1) / words.length,
        charStart: match.index,
        charEnd: match.index + match[0].length,
      })),
    },
  };
  const identity = {
    documentId: id,
    sectionId: 'first',
    sourceText: text,
    start: 0,
    end: words.length,
    synthesisIdentity: 'controlled-fixture-v1',
  };
  const chapter = await commitPreparedPart(await openPreparedChapter(identity), input);
  const silent = bytes.slice();
  silent.fill(0, 44);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', silent)).toString('hex');
  const corrupt = { ...chapter, parts: [{ ...chapter.parts[0], sha256: hash }] };
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('cadence-prepared-chunks-v1', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  t.after(() => db.close());
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['chapters', 'chunks'], 'readwrite');
    tx.objectStore('chapters').put(corrupt);
    tx.objectStore('chunks').put({
      key: corrupt.parts[0].key,
      chapterKey: corrupt.key,
      audio: new Blob([silent], { type: 'audio/wav' }),
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  return { input, corrupt, silent };
}
function holdCorruptDigest(t, silent, callNumber) {
  const original = crypto.subtle.digest.bind(crypto.subtle);
  const held = defer(),
    release = defer();
  let calls = 0;
  t.mock.method(crypto.subtle, 'digest', async (...args) => {
    const candidate = new Uint8Array(args[1]);
    if (
      candidate.byteLength === silent.length &&
      candidate.subarray(44).every((value) => value === 0) &&
      ++calls === callNumber
    ) {
      held.resolve();
      await release.promise;
    }
    return original(...args);
  });
  t.after(() => release.resolve());
  return { held: held.promise, release: release.resolve };
}

test('a stale cache validator cannot delete the valid same-key replacement committed by another repair', async (t) => {
  const { input, corrupt, silent } = await corruptLegacyFixture(t, 'repair-race');
  const gate = holdCorruptDigest(t, silent, 2);
  const first = validatePreparedChapter(corrupt);
  const second = validatePreparedChapter(corrupt);
  await gate.held;
  const gap = await first;
  assert.equal(gap.parts.length, 0);
  const replacement = await commitPreparedPart(gap, input);
  assert.equal(replacement.parts.length, 1);
  gate.release();
  const revalidated = await second;
  const final = await readPreparedChapter(corrupt.key);
  assert.equal(
    final.parts.length,
    1,
    'stale validation must compare the old part fingerprint before deletion',
  );
  assert.equal(final.parts[0].sha256, replacement.parts[0].sha256);
  assert.equal(final.complete, true);
  assert.equal(
    revalidated.parts[0]?.sha256,
    replacement.parts[0].sha256,
    'caller receives the valid replacement rather than stale metadata',
  );
  await readPreparedPart(final, final.parts[0], undefined, true);
});

test('removing a chapter during cache validation neither throws a missing-row TypeError nor resurrects the deleted audio', async (t) => {
  const { corrupt, silent } = await corruptLegacyFixture(t, 'repair-removed');
  const gate = holdCorruptDigest(t, silent, 1);
  const validation = validatePreparedChapter(corrupt);
  await gate.held;
  await removePreparedChapter(corrupt.key);
  gate.release();
  const result = await validation;
  assert.equal(result.parts.length, 0, 'deleted audio cannot remain ready in the caller snapshot');
  assert.equal(result.complete, false);
  assert.equal(
    await readPreparedChapter(corrupt.key),
    null,
    'validation cannot recreate an explicitly removed chapter',
  );
});
