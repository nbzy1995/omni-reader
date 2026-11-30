/** Persistence/metadata fixtures only: no speech model or audible playback. */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { indexedDB } from 'fake-indexeddb';
import {
  commitPreparedPart,
  openPreparedChapter,
  readPreparedChapter,
  validatePreparedChapter,
} from '../lib/reader/prepared-audio.ts';
import { synthesize } from '../lib/reader/provider.ts';

const previous = { indexedDB: globalThis.indexedDB, fetch: globalThis.fetch };
globalThis.indexedDB = indexedDB;
after(() => {
  if (previous.indexedDB === undefined) delete globalThis.indexedDB;
  else globalThis.indexedDB = previous.indexedDB;
  globalThis.fetch = previous.fetch;
});

let nextDocument = 0;
function fixture(text) {
  const sampleRate = 8000,
    frames = 800;
  const bytes = new Uint8Array(44 + frames * 2),
    view = new DataView(bytes.buffer);
  for (const [offset, value] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ]) {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
  }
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
  const lexical = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  const duration = frames / sampleRate;
  const result = {
    audio: new Blob([bytes], { type: 'audio/wav' }),
    duration,
    model: 'fixture',
    timing: 'model',
    timings: lexical.map((match, i) => ({
      start: (i * duration) / lexical.length,
      end: ((i + 1) * duration) / lexical.length,
      charStart: match.index,
      charEnd: match.index + match[0].length,
    })),
  };
  return {
    bytes,
    result,
    start: 0,
    end: words.length,
    charOffset: 0,
    text,
    wordOffsets: words.map((match) => ({ start: match.index, end: match.index + match[0].length })),
  };
}

async function save(text) {
  const input = fixture(text);
  const chapter = await openPreparedChapter({
    documentId: `metadata-review-${++nextDocument}`,
    sectionId: 'first',
    sourceText: text,
    start: 0,
    end: input.end,
    synthesisIdentity: 'controlled-fixture-v1',
  });
  return commitPreparedPart(chapter, input);
}

async function damageMetadata(chapter, mutate) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('cadence-prepared-chunks-v1', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('chapters', 'readwrite'),
        store = tx.objectStore('chapters');
      const request = store.get(chapter.key);
      request.onsuccess = () => {
        const value = request.result;
        mutate(value);
        store.put(value);
      };
      tx.oncomplete = resolve;
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

test('saved audio cannot remain complete after an interior word timing is dropped', async () => {
  const chapter = await save('Alpha beta gamma 7');
  assert.equal(chapter.complete, true);
  await damageMetadata(chapter, (saved) => saved.parts[0].timings.splice(1, 1));
  await assert.rejects(readPreparedChapter(chapter.key), /metadata is damaged/);
});

test('saved timing coverage allows punctuation and whitespace gaps with true UTF-16 offsets', async () => {
  const chapter = await save('“𐐀lpha,”\n beta ７!');
  const reloaded = await validatePreparedChapter(await readPreparedChapter(chapter.key));
  assert.equal(reloaded.complete, true);
  assert.equal(reloaded.parts[0].timings[0].charStart, 1);
  assert.equal(reloaded.parts[0].timings[0].charEnd, 7);
  assert.equal(reloaded.parts[0].timings.length, 3);
});

test('saved timing cannot cover only half of a non-BMP source letter', async () => {
  const chapter = await save('𐐀 beta');
  await damageMetadata(chapter, (saved) => {
    saved.parts[0].timings[0].charEnd = 1;
  });
  await assert.rejects(readPreparedChapter(chapter.key), /metadata is damaged/);
});

test('provider preserves a real synthesis identity without inventing one for legacy responses', async () => {
  const text = 'Alpha beta',
    input = fixture(text);
  for (const value of ['cadence-native-v1:' + 'a'.repeat(64), undefined, 123, '']) {
    globalThis.fetch = async () =>
      Response.json({
        sourceText: text,
        model: 'kokoro',
        audioBase64: Buffer.from(input.bytes).toString('base64'),
        duration: input.result.duration,
        timings: input.result.timings,
        timing: 'model',
        synthesisIdentity: value,
      });
    const result = await synthesize(text, {
      endpoint: 'http://127.0.0.1:8765',
      model: 'kokoro',
      voice: 'af_heart',
    });
    assert.equal(result.synthesisIdentity, typeof value === 'string' && value ? value : undefined);
  }
});
