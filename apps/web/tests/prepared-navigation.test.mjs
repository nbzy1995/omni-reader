/** Navigation/storage race fixtures only: no model inference or audible playback. */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { ReaderPlayback } from '../lib/reader/playback.ts';
import { indexDocument } from '../lib/reader/documents.ts';

const previous = {
  fetch: globalThis.fetch,
  indexedDB: globalThis.indexedDB,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};
globalThis.indexedDB = new IDBFactory();
globalThis.cancelAnimationFrame = () => {};
after(() => {
  globalThis.fetch = previous.fetch;
  for (const name of ['indexedDB', 'cancelAnimationFrame']) {
    if (previous[name] === undefined) delete globalThis[name];
    else globalThis[name] = previous[name];
  }
});

const revision = 'cadence-native-v1:' + '9'.repeat(64);
let nextDocument = 0;
function document(texts) {
  return {
    id: `prepared-navigation-${++nextDocument}`,
    title: 'Navigation fixture',
    author: '',
    format: 'text',
    importedAt: 0,
    warnings: [],
    sections: texts.map((text, index) => ({
      id: `section-${index}`,
      title: `Section ${index + 1}`,
      blocks: [
        text
          ? { id: `block-${index}`, kind: 'paragraph', text }
          : { id: `image-${index}`, kind: 'image', text: '', alt: 'Image-only section' },
      ],
    })),
  };
}

function response(text) {
  const words = [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  const sampleRate = 8000,
    frames = words.length * sampleRate;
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
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 1200, true);
  return Response.json({
    sourceText: text,
    model: 'controlled-pcm',
    audioBase64: Buffer.from(bytes).toString('base64'),
    duration: frames / sampleRate,
    timing: 'model',
    synthesisIdentity: revision,
    timings: words.map((match, i) => ({
      start: i,
      end: i + 1,
      charStart: match.index,
      charEnd: match.index + match[0].length,
    })),
  });
}

function create(t, texts, onPreparation = () => {}) {
  let narrationCalls = 0;
  globalThis.fetch = async (_url, init) => {
    if (!init?.body) return Response.json({ synthesisIdentity: revision });
    narrationCalls++;
    return response(JSON.parse(init.body).text);
  };
  const doc = document(texts),
    player = new ReaderPlayback(() => {}, onPreparation);
  player.load(doc, indexDocument(doc));
  player.configure({
    mode: 'bridge',
    endpoint: 'http://127.0.0.1:8765',
    model: 'kokoro',
    voice: 'af_heart',
  });
  t.after(() => player.dispose());
  return { player, doc, narrationCalls: () => narrationCalls };
}

test('paused timed arrows work before the first playback and after an explicit seek', async (t) => {
  const { player, narrationCalls } = create(t, [
    'One two three four five six seven eight nine ten.',
  ]);
  await player.prepareChapter(0);
  const count = narrationCalls();
  player.seek(6);
  assert.equal(player.state.status, 'paused');
  player.skip(-5);
  assert.equal(player.state.word, 1);
  player.skip(5);
  assert.equal(player.state.word, 6);
  player.skip(50);
  assert.equal(player.state.word, 9);
  player.skip(-50);
  assert.equal(player.state.word, 0);
  assert.equal(narrationCalls(), count, 'navigation only reads real prepared timings');
});

test('timed arrows cross empty image-only sections in both directions', async (t) => {
  const { player } = create(t, ['', 'Alpha beta.', '', 'Gamma delta.', '']);
  assert.deepEqual(player.index.sectionStarts, [0, 0, 2, 2, 4]);
  await player.prepareBook();
  player.seek(2);
  player.skip(-5);
  assert.equal(
    player.state.word,
    0,
    'the preceding spoken chapter remains reachable through empty sections',
  );
  player.skip(5);
  assert.equal(
    player.state.word,
    3,
    'the next spoken chapter remains reachable through empty sections',
  );
});

test('timed arrows do not cross a real unprepared chapter', async (t) => {
  const { player } = create(t, ['Alpha beta.', '', 'Gamma delta.', '', 'Epsilon zeta.']);
  await player.prepareChapter(0);
  await player.prepareChapter(4);
  player.seek(0);
  player.skip(5);
  assert.equal(player.state.word, 1, 'an unprepared spoken interval is an explicit boundary');
  player.seek(4);
  player.skip(-5);
  assert.equal(player.state.word, 4);
});

test('punctuation-only source tokens can use the next real speech boundary without invented timings', async (t) => {
  const { player } = create(t, ['*** Alpha — beta ***']);
  await player.prepareChapter(0);
  assert.equal(player.canPlayPrepared(0), true, 'a decorative chapter opening must not block Play');
  assert.equal(
    player.canPlayPrepared(2),
    true,
    'an interior dash can advance to the next measured word',
  );
  assert.equal(
    player.canPlayPrepared(4),
    false,
    'trailing punctuation does not invent a later speech boundary',
  );
  const chapter = [...player.prepared.values()][0];
  assert.equal(chapter.parts[0].timings.length, 2);
  assert.deepEqual(
    chapter.parts[0].timings.map(({ charStart, charEnd }) => [charStart, charEnd]),
    [
      [4, 9],
      [12, 16],
    ],
  );
});

test('Clear saved audio invalidates an inspection already validating a saved Blob', async (t) => {
  const preparations = [];
  const { player, doc, narrationCalls } = create(t, ['Alpha beta.'], (state) =>
    preparations.push({ ...state }),
  );
  await player.prepareChapter(0);
  const count = narrationCalls();
  player.load(doc, indexDocument(doc));
  assert.equal(player.canPlayPrepared(0), false);

  let release, entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const blocked = new Promise((resolve) => {
    entered = resolve;
  });
  const originalArrayBuffer = Blob.prototype.arrayBuffer;
  let paused = false;
  Blob.prototype.arrayBuffer = async function () {
    const bytes = await originalArrayBuffer.call(this);
    if (!paused) {
      paused = true;
      entered();
      await gate;
    }
    return bytes;
  };
  try {
    const inspection = player.inspectPrepared(0);
    await blocked;
    await player.clearPreparedAudio();
    release();
    await inspection;
  } finally {
    release();
    Blob.prototype.arrayBuffer = originalArrayBuffer;
  }
  assert.equal(
    player.canPlayPrepared(0),
    false,
    'a stale validation cannot reattach deleted metadata',
  );
  assert.notEqual(preparations.at(-1).status, 'ready');
  await player.inspectPrepared(0);
  assert.equal(player.canPlayPrepared(0), false, 'the saved chapter was actually removed');
  assert.equal(
    narrationCalls(),
    count,
    'inspection and deletion must not synthesize replacement audio',
  );
});
