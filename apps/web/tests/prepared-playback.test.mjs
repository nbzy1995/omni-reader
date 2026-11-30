/** Eligibility/state regression only. Provider PCM and IndexedDB are test
 * fixtures; these tests do not verify model inference or audible playback. */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { indexedDB } from 'fake-indexeddb';
import { ReaderPlayback } from '../lib/reader/playback.ts';
import { indexDocument } from '../lib/reader/documents.ts';

const previous = {
  fetch: globalThis.fetch,
  indexedDB: globalThis.indexedDB,
  cancelAnimationFrame: globalThis.cancelAnimationFrame,
};
globalThis.indexedDB = indexedDB;
globalThis.cancelAnimationFrame = () => {};
after(() => {
  globalThis.fetch = previous.fetch;
  if (previous.indexedDB === undefined) delete globalThis.indexedDB;
  else globalThis.indexedDB = previous.indexedDB;
  if (previous.cancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame;
  else globalThis.cancelAnimationFrame = previous.cancelAnimationFrame;
});

let nextDocument = 0;
function document(text = '  “Alpha beta gamma delta.”') {
  return {
    id: `prepared-eligibility-${++nextDocument}`,
    title: 'Fixture',
    author: '',
    format: 'text',
    importedAt: 0,
    warnings: [],
    sections: [
      { id: 'first', title: 'First', blocks: [{ id: 'first-text', kind: 'paragraph', text }] },
      {
        id: 'second',
        title: 'Second',
        blocks: [{ id: 'second-text', kind: 'paragraph', text: 'Another chapter begins here.' }],
      },
    ],
    outline: [
      { id: 'first-outline', title: 'First', section: 0, block: 0, offset: 0, depth: 0 },
      { id: 'second-outline', title: 'Second', section: 1, block: 0, offset: 0, depth: 0 },
    ],
  };
}
const selection = {
  mode: 'bridge',
  endpoint: 'http://127.0.0.1:8765',
  model: 'kokoro',
  voice: 'af_heart',
  instruction: '',
};
function playerFor(doc, onPreparation = () => {}) {
  const player = new ReaderPlayback(() => {}, onPreparation);
  player.load(doc, indexDocument(doc));
  player.configure(selection);
  return player;
}
function response(body, { timed = true, mergeFirstTwo = false } = {}) {
  const words = [...body.text.matchAll(/\S+/gu)];
  const sampleRate = 8000,
    framesPerWord = 400;
  const bytes = new Uint8Array(44 + words.length * framesPerWord * 2);
  const view = new DataView(bytes.buffer);
  const cc = (offset, text) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i);
  };
  cc(0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  cc(8, 'WAVE');
  cc(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  cc(36, 'data');
  view.setUint32(40, bytes.length - 44, true);
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 2000, true);
  let timings = words.map((word, i) => ({
    start: i * 0.05,
    end: (i + 1) * 0.05,
    charStart: word.index,
    charEnd: word.index + word[0].length,
  }));
  if (mergeFirstTwo) {
    timings[0] = { ...timings[0], end: timings[1].end, charEnd: timings[1].charEnd };
    timings.splice(1, 1);
  }
  return Response.json({
    sourceText: body.text,
    model: body.model,
    audioBase64: Buffer.from(bytes).toString('base64'),
    mimeType: 'audio/wav',
    duration: (words.length * framesPerWord) / sampleRate,
    timings: timed ? timings : [],
    timing: timed ? 'model' : 'none',
  });
}
function bridge(options) {
  const calls = [];
  let loaded = true;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (!loaded) throw new Error('The same model is unloaded.');
    return response(body, options);
  };
  return {
    calls,
    unload() {
      loaded = false;
    },
  };
}

test('complete matching prepared audio remains eligible after model unload and a persisted-cache inspection', async (t) => {
  const provider = bridge();
  const doc = document();
  const preparations = [];
  const player = playerFor(doc, (state) => preparations.push({ ...state }));
  t.after(() => player.dispose());
  assert.equal(player.canPlayPrepared(1), false);
  await player.prepareChapter(0);
  assert.equal(preparations.at(-1).status, 'ready');
  assert.equal(preparations.at(-1).persisted, true);
  const generated = provider.calls.length;
  provider.unload();
  player.stop();
  player.configure({ model: 'kokoro', rate: 1.5, volume: 0.4 });
  for (const word of [0, 1, 3]) assert.equal(player.canPlayPrepared(word), true, `word ${word}`);
  player.cancelPreparation();
  assert.equal(preparations.at(-1).status, 'idle');
  assert.equal(
    player.canPlayPrepared(1),
    true,
    'eligibility comes from audio, not the UI ready label',
  );
  player.load(doc, indexDocument(doc));
  assert.equal(
    player.canPlayPrepared(1),
    false,
    'disk cache needs explicit inspection after loading a document',
  );
  await player.inspectPrepared(0);
  assert.equal(player.canPlayPrepared(1), true);
  assert.equal(
    provider.calls.length,
    generated,
    'eligibility and disk inspection never call the unloaded provider',
  );
  for (const word of [-1, 0.5, NaN, Infinity, 99])
    assert.equal(player.canPlayPrepared(word), false);
  player.dispose();
  assert.equal(player.canPlayPrepared(1), false);
});

test('voice, model, endpoint, instruction, mode, and selected section must match the prepared chapter', async (t) => {
  bridge();
  const player = playerFor(document());
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  const second = player.index.sectionStarts[1];
  player.seek(second);
  assert.equal(
    player.canPlayPrepared(second),
    false,
    'a ready first chapter cannot enable an unprepared second chapter',
  );
  assert.equal(player.canPlayPrepared(1), true, 'the explicit requested word controls the check');
  for (const changed of [
    { voice: 'af_bella' },
    { model: 'qwen' },
    { endpoint: 'http://127.0.0.1:9999' },
    { instruction: 'Different delivery' },
    { mode: 'browser' },
    { mode: 'hosted' },
    { mode: 'system' },
  ]) {
    player.configure(changed);
    assert.equal(player.canPlayPrepared(1), false, JSON.stringify(changed));
    await player.inspectPrepared(0);
    assert.equal(
      player.canPlayPrepared(1),
      false,
      'inspection must not attach another selection’s audio',
    );
    player.configure(selection);
    await player.inspectPrepared(0);
    assert.equal(
      player.canPlayPrepared(1),
      true,
      'only the original matching selection recovers the saved chapter',
    );
  }
});

test('source and section replacement cannot retain eligibility through an old ready state', async (t) => {
  bridge();
  const doc = document();
  const player = playerFor(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  assert.equal(player.canPlayPrepared(1), true);
  const sectionId = doc.sections[0].id;
  doc.sections[0].id = 'replacement-section';
  assert.equal(player.canPlayPrepared(1), false);
  doc.sections[0].id = sectionId;
  assert.equal(player.canPlayPrepared(1), true);
  doc.sections[0].blocks[0].text = '  “Other beta gamma delta.”';
  assert.equal(
    player.canPlayPrepared(1),
    false,
    'same document ID and target word do not make changed chapter text valid',
  );
  player.load(doc, indexDocument(doc));
  await player.inspectPrepared(0);
  assert.equal(
    player.canPlayPrepared(1),
    false,
    'persisted identity includes the exact changed source',
  );
});

test('untimed audio and a target inside a combined timing cannot claim an exact prepared start', async (t) => {
  bridge({ timed: false });
  const untimed = playerFor(document());
  t.after(() => untimed.dispose());
  await untimed.prepareChapter(0);
  assert.equal(untimed.canPlayPrepared(0), false);
  assert.equal(untimed.canPlayPrepared(1), false);
  bridge({ mergeFirstTwo: true });
  const combined = playerFor(document());
  t.after(() => combined.dispose());
  await combined.prepareChapter(0);
  assert.equal(combined.canPlayPrepared(0), true, 'the first word retains its own measured start');
  assert.equal(
    combined.canPlayPrepared(1),
    false,
    'the next word has no independent measured start',
  );
  assert.equal(combined.canPlayPrepared(2), true, 'later independent timing remains usable');
});

test('a partially generated chapter is ineligible until all requested passages finish', async (t) => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (++calls === 2) await pending;
    return response(body);
  };
  const text = Array.from({ length: 180 }, (_, i) => `word${i}${i % 10 === 9 ? '.' : ''}`).join(
    ' ',
  );
  const player = playerFor(document(text));
  t.after(() => player.dispose());
  const preparing = player.prepareChapter(0);
  for (let i = 0; calls < 2 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 2);
  assert.equal(player.canPlayPrepared(0), false);
  assert.equal(player.canPlayPrepared(155), false);
  finish();
  await preparing;
  assert.equal(player.canPlayPrepared(0), true);
  assert.equal(player.canPlayPrepared(155), true);
});
