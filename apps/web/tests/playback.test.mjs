/** Mocked clocks/network only: these tests do not claim audible voice quality. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { IDBFactory, IDBDatabase } from 'fake-indexeddb';
import {
  preparedSessionUsage,
  PREPARED_SESSION_MAX_BYTES,
  removePreparedDocument,
  openPreparedChapter,
  commitPreparedPart,
} from '../lib/reader/prepared-audio.ts';
globalThis.indexedDB = new IDBFactory();
import { ReaderPlayback } from '../lib/reader/playback.ts';
import { BufferedAudio } from '../lib/reader/buffered-audio.ts';
import { getReadingUnits } from '../lib/reader/outline.ts';
import { getBrowserVoiceIdentity } from '../lib/reader/browser-voice.ts';
import { indexDocument, getTextRange } from '../lib/reader/documents.ts';

let frameId = 0;
const frames = new Map();
globalThis.requestAnimationFrame = (fn) => {
  const id = ++frameId;
  frames.set(id, fn);
  return id;
};
globalThis.cancelAnimationFrame = (id) => frames.delete(id);
function animationFrame() {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) callback();
}

class MockBuffer {
  constructor(channels, length, sampleRate) {
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = Array.from({ length: channels }, () => new Float32Array(length).fill(0.1));
  }
  getChannelData(channel) {
    return this.channels[channel];
  }
}
class MockNode {
  constructor(context) {
    this.context = context;
    this.playbackRate = { value: 1 };
    this.stopped = false;
    this.connected = [];
  }
  connect(node) {
    this.connected.push(node);
    return node;
  }
  disconnect() {
    this.connected = [];
  }
  start(when, offset = 0) {
    this.when = when;
    this.offset = offset;
    this.end = when + (this.buffer.duration - offset) / this.playbackRate.value;
    this.context.started.push(this);
  }
  stop() {
    this.stopped = true;
  }
}
class MockContext {
  static instances = [];
  constructor() {
    this.currentTime = 0;
    this.sampleRate = 48000;
    this.state = 'suspended';
    this.destination = {};
    this.started = [];
    this.gains = [];
    MockContext.instances.push(this);
  }
  createGain() {
    const node = { gain: { value: 1 }, connect() {}, disconnect() {} };
    this.gains.push(node);
    return node;
  }
  createBuffer(channels, frames, sampleRate) {
    return new MockBuffer(channels, frames, sampleRate);
  }
  createBufferSource() {
    return new MockNode(this);
  }
  async decodeAudioData(data) {
    const view = new DataView(data);
    const sampleRate = view.getUint32(24, true);
    const buffer = new MockBuffer(
      view.getUint16(22, true),
      view.getUint32(40, true) / view.getUint16(32, true),
      sampleRate,
    );
    for (let i = 0; i < buffer.length; i++)
      buffer.channels[0][i] = view.getInt16(44 + i * 2, true) / 32768;
    return buffer;
  }
  async resume() {
    this.state = 'running';
  }
  async suspend() {
    this.state = 'suspended';
  }
  async close() {
    this.state = 'closed';
  }
  advance(seconds) {
    if (this.state !== 'running') return;
    const target = this.currentTime + seconds;
    for (const node of [...this.started].sort((a, b) => a.end - b.end)) {
      if (!node.stopped && !node.fired && node.end <= target) {
        this.currentTime = Math.max(this.currentTime, node.end);
        node.fired = true;
        node.onended?.();
      }
    }
    this.currentTime = target;
    animationFrame();
  }
}
globalThis.AudioContext = MockContext;
globalThis.SpeechSynthesisUtterance = class {
  constructor(text) {
    this.text = text;
  }
};
const voice = { name: 'Mock voice', voiceURI: 'mock', lang: 'en-US', localService: true };
globalThis.speechSynthesis = {
  utterances: [],
  getVoices: () => [voice],
  cancel() {},
  pause() {},
  resume() {},
  speak(utterance) {
    this.utterances.push(utterance);
    utterance.onstart?.();
  },
};

const originalFetch = globalThis.fetch;
let documentSequence = 0;
let serverRevision = 'cadence-native-v1:' + 'a'.repeat(64);
const baseDoc = (
  text = 'One two three. Four five six. Seven eight nine. Ten eleven twelve.',
  id = `fixture-${++documentSequence}`,
) => ({
  id,
  title: 'Fixture',
  author: '',
  format: 'text',
  importedAt: 0,
  warnings: [],
  sections: [{ id: 's', title: 'Chapter', blocks: [{ id: 'b', kind: 'paragraph', text }] }],
});
const create = (document = baseDoc(), onPrepare = () => {}, onQueue = () => {}) => {
  if (document.outline === undefined)
    document.outline = document.sections.map((section, i) => ({
      id: `nav-${i}`,
      title: section.title,
      section: i,
      block: 0,
      offset: 0,
      depth: 0,
    }));
  const player = new ReaderPlayback(() => {}, onPrepare, onQueue);
  player.load(document, indexDocument(document));
  player.configure({ mode: 'bridge', model: 'kokoro' });
  return player;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function waitFor(condition) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await settle();
  }
  throw new Error('Expected asynchronous state was not reached.');
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
function response(
  text,
  {
    secondsPerWord = 0.5,
    timed = true,
    sample = 3000,
    revision = serverRevision,
    sampleRate = 8000,
  } = {},
) {
  const document = baseDoc(text);
  const words = indexDocument(document).words;
  const frameCount = Math.max(1, Math.round(words.length * secondsPerWord * sampleRate));
  const bytes = new Uint8Array(44 + frameCount * 2);
  const view = new DataView(bytes.buffer);
  const cc = (offset, value) => {
    for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i);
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
  view.setUint32(40, frameCount * 2, true);
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, sample, true);
  return Response.json({
    sourceText: text,
    audioBase64: Buffer.from(bytes).toString('base64'),
    mimeType: 'audio/wav',
    duration: frameCount / sampleRate,
    timings: timed
      ? words.map((word, i) => ({
          start: i * secondsPerWord,
          end: (i + 1) * secondsPerWord,
          charStart: word.start,
          charEnd: word.end,
        }))
      : [],
    timing: timed ? 'model' : 'none',
    model: 'mock-pcm',
    synthesisIdentity: revision,
  });
}
function provider(fn) {
  globalThis.fetch = async (url, init) =>
    !init?.body ? Response.json({ synthesisIdentity: serverRevision }) : fn(url, init);
}
function immediate(options) {
  const requests = [];
  provider(async (url, init) => {
    const text = JSON.parse(init.body).text;
    requests.push({ url, text, signal: init.signal });
    return response(text, options);
  });
  return requests;
}

await test('scheduled buffers are contiguous without waiting for onended; volume/rate preserve source position', async () => {
  const context = new MockContext();
  let pitchRate;
  let pitchReports;
  const audio = new BufferedAudio(() => {}, {
    createContext: () => context,
    scheduleLead: 0.01,
    createPitchStage: async () => (rate, report) => {
      pitchRate = rate;
      pitchReports = report;
      return { node: { connect() {}, disconnect() {} }, dispose() {} };
    },
  });
  await audio.resume();
  audio.append(1, new MockBuffer(1, 80000, 8000));
  audio.append(2, new MockBuffer(1, 16000, 8000));
  assert.equal(context.started.length, 2);
  assert.equal(context.started[1].when, context.started[0].end);
  context.advance(3.01);
  assert.equal(audio.snapshot().position.time, 3);
  await audio.setRate(1.5);
  audio.setVolume(0.3);
  assert.equal(pitchRate, 1.5);
  assert.equal(context.started.at(-2).playbackRate.value, 1.5);
  assert.equal(context.started.at(-2).offset, 3);
  assert.equal(context.gains[0].gain.value, 0.3);
  assert.equal(context.started.at(-1).when, context.started.at(-2).end);
  pitchReports(480);
  context.advance(0.02);
  assert.ok(
    Math.abs(audio.snapshot().position.time - 3) < 0.001,
    'source clock accounts for reported processor padding',
  );
  audio.pause();
  const paused = audio.snapshot().position.time;
  context.advance(20);
  assert.equal(audio.snapshot().position.time, paused);
  await audio.resume();
  assert.equal(context.started.at(-2).offset, paused);
  audio.dispose();
  assert.equal(context.state, 'closed');
});

const longText = (words, prefix = 'word') =>
  Array.from({ length: words }, (_, i) => `${prefix}${i}${i % 10 === 9 ? '.' : ''}`).join('  ');
async function finishPlayback(player, { animate = true, limit = 2000 } = {}) {
  const context = MockContext.instances.at(-1);
  for (
    let i = 0;
    i < limit && player.state.status !== 'ended' && player.state.status !== 'error';
    i++
  ) {
    context.advance(0.5);
    if (!animate) frames.clear();
    await settle();
    await settle();
    assert.ok((player.state.bufferedSeconds || 0) < 40, 'decoded playback window stays bounded');
  }
  assert.equal(player.state.status, 'ended', player.state.error);
  return context;
}
function contiguous(context) {
  const nodes = context.started.filter((node) => node.fired);
  for (let i = 1; i < nodes.length; i++)
    assert.ok(
      Math.abs(nodes[i].when - nodes[i - 1].end) < 1e-8,
      `boundary ${i} is sample-contiguous`,
    );
  return nodes;
}

await test('a short direct Play saves its exact source; pause/resume and measured seeks retain source timing', async (t) => {
  const requests = immediate({ secondsPerWord: 1 });
  const player = create();
  t.after(() => player.dispose());
  await player.play();
  const context = MockContext.instances.at(-1);
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].text, player.doc.sections[0].blocks[0].text);
  player.skip(4);
  assert.equal(player.state.word, 4);
  assert.equal(context.started.at(-1).offset, 4);
  player.pause();
  assert.equal(context.state, 'suspended');
  await player.play();
  assert.equal(player.state.word, 4);
  assert.equal(requests.length, 1);
  context.advance(0.8);
  assert.equal(typeof player.state.startupMs, 'number');
  await player.play(7);
  assert.equal(player.state.word, 7);
  assert.equal(requests.length, 1);
  assert.equal(context.started.at(-1).offset, 7, 'exact seek reuses the measured saved timestamp');
});

await test('explicit preparation saves all slow passages before cached playback with no inference', async (t) => {
  const requests = [],
    gates = [];
  let inFlight = 0,
    peak = 0;
  provider((_url, init) => {
    const text = JSON.parse(init.body).text,
      gate = deferred();
    requests.push({ text, signal: init.signal });
    gates.push(gate);
    inFlight++;
    peak = Math.max(peak, inFlight);
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise.finally(() => inFlight--);
  });
  const doc = baseDoc(longText(155)),
    prep = [];
  const player = create(doc, (state) => prep.push({ ...state }));
  t.after(() => player.dispose());
  const preparing = player.prepareChapter(0);
  for (let i = 0; i < 3; i++) {
    await waitFor(() => requests.length > i);
    assert.equal(
      player.audio,
      undefined,
      'preparation never allocates or changes a playback clock',
    );
    gates[i].resolve(response(requests[i].text));
  }
  await preparing;
  assert.equal(peak, 1);
  assert.equal(prep.at(-1).completed, 155);
  const submitted = requests.flatMap((item) => item.text.trim().split(/\s+/u));
  assert.deepEqual(
    submitted,
    indexDocument(doc).words.map((word) => word.text),
  );
  provider(() => {
    throw new Error('No synthesis is permitted during prepared playback.');
  });
  await player.play();
  const context = MockContext.instances.at(-1);
  await finishPlayback(player, { animate: false });
  assert.equal(player.state.underflows, 0);
  assert.equal(player.state.word, 154);
  assert.ok(contiguous(context).length > 3);
  assert.equal(player.settings.model, 'kokoro');
  assert.equal(player.settings.voice, 'af_heart');
  assert.equal(player.settings.rate, 1);
  for (const chunk of player.cache.values())
    assert.equal(chunk.result.pcm, undefined, 'decoded inference arrays are not retained');
});

await test('pause during progressive Play aborts pending generation; reload preparation reuses the first saved phrase', async (t) => {
  const doc = baseDoc(longText(130)),
    requests = [];
  let second;
  provider((_url, init) => {
    const text = JSON.parse(init.body).text;
    requests.push({ text, signal: init.signal });
    if (requests.length === 1) return Promise.resolve(response(text));
    const gate = deferred();
    second = gate;
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise;
  });
  const first = create(doc);
  t.after(() => first.dispose());
  const starting = first.play();
  await waitFor(() => requests.length === 2);
  first.pause();
  await starting;
  assert.equal(first.state.status, 'paused');
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(
    MockContext.instances.at(-1).started.length,
    1,
    'the first phrase already began before later inference',
  );
  second.resolve(response(requests[1].text));
  await settle();
  assert.equal(first.state.status, 'paused');
  first.dispose();
  const resumed = immediate(),
    next = create(doc);
  t.after(() => next.dispose());
  await next.prepareChapter(0);
  await next.play();
  assert.equal(resumed.length, 2);
  assert.ok(
    resumed[0].text.startsWith('word10'),
    'the committed first short source phrase is not regenerated',
  );
  assert.equal(next.canPlayPrepared(129), true);
});

await test('a late old book response cannot schedule audio or overwrite a newly opened book', async (t) => {
  const requests = [];
  provider((_url, init) => {
    const gate = deferred();
    requests.push({ ...gate, text: JSON.parse(init.body).text });
    return gate.promise;
  });
  const player = create(baseDoc('Old source.'));
  t.after(() => player.dispose());
  const old = player.play();
  await waitFor(() => requests.length === 1);
  const fresh = baseDoc('New exact source.');
  player.load(fresh, indexDocument(fresh));
  const next = player.play();
  await settle();
  assert.equal(
    requests.length,
    1,
    'the single synthesis lane waits for the old invocation to settle',
  );
  requests[0].resolve(response(requests[0].text));
  await waitFor(() => requests.length === 2);
  requests[1].resolve(response(requests[1].text));
  await Promise.all([old, next]);
  assert.equal(player.doc.id, fresh.id);
  assert.equal(player.state.status, 'playing');
  assert.equal(MockContext.instances.at(-1).started.length, 1);
  assert.equal(requests[1].text, fresh.sections[0].blocks[0].text);
});

await test('an unprepared next chapter is a visible boundary; another Play prepares it instead of restarting the book', async (t) => {
  const requests = immediate();
  const doc = baseDoc(longText(45, 'first'));
  doc.sections.push({
    id: 'second',
    title: 'Second',
    blocks: [{ id: 'b2', kind: 'paragraph', text: longText(30, 'second') }],
  });
  const player = create(doc);
  t.after(() => player.dispose());
  await player.play();
  await finishPlayback(player);
  assert.equal(player.state.word, 44);
  assert.equal(player.state.timing, 'Section finished');
  assert.equal(player.state.underflows, 0);
  assert.ok(
    requests.every((request) => request.text.startsWith('first')),
    'default Play stays within the selected natural unit',
  );
  const priorCount = requests.length;
  await player.play();
  assert.equal(player.state.word, 45);
  assert.ok(requests[priorCount].text.startsWith('second0'));
  await finishPlayback(player);
  assert.equal(player.state.word, 74);
  assert.equal(player.state.timing, 'Finished');
});

await test('Prepare book persists every chapter; a fresh player reads them with zero inference and gapless chapter boundaries', async (t) => {
  const requests = immediate({ secondsPerWord: 0.25 });
  const doc = baseDoc('');
  doc.sections = Array.from({ length: 3 }, (_, s) => ({
    id: `s${s}`,
    title: `Part ${s}`,
    blocks: [{ id: `b${s}`, kind: 'paragraph', text: longText(110, `s${s}word`) }],
  }));
  doc.outline = []; // One natural unit spanning three physical source sections.
  const prepared = [];
  const first = create(doc, (state) => prepared.push({ ...state }));
  await first.prepareBook();
  assert.equal(prepared.at(-1).scope, 'book');
  assert.equal(prepared.at(-1).completedSections, 3);
  assert.equal(prepared.at(-1).completed, 330);
  assert.equal(first.audio, undefined, 'preparing a book does not allocate a decoded audio clock');
  assert.equal(
    first.cache.size,
    0,
    'preparation does not retain waveform objects in the playback cache',
  );
  for (const chapter of first.prepared.values())
    for (const part of chapter.parts) {
      assert.equal(part.audio, undefined, 'the in-memory manifest contains metadata only');
      assert.equal(part.pcm, undefined);
      assert.ok(part.end - part.start <= 60, 'the persistent unit is a bounded natural phrase');
    }
  first.dispose();
  assert.deepEqual(
    requests.flatMap((item) => item.text.trim().split(/\s+/u)),
    indexDocument(doc).words.map((word) => word.text),
  );
  provider(() => {
    throw new Error('Saved playback must not invoke the voice.');
  });
  const player = create(doc);
  t.after(() => player.dispose());
  await player.play();
  const context = await finishPlayback(player);
  assert.equal(player.state.word, 329);
  assert.equal(player.state.underflows, 0);
  const nodes = contiguous(context);
  assert.ok(nodes.length > 6);
  assert.equal(
    nodes.reduce(
      (sum, node) => sum + node.buffer.length - Math.round(node.offset * node.buffer.sampleRate),
      0,
    ),
    330 * 0.25 * 8000,
    'every original PCM frame plays exactly once across slices and chapters',
  );
  assert.ok(
    nodes.every((node) => node.playbackRate.value === 1),
    'prepared continuity does not slow or stretch source audio',
  );
  assert.ok(
    [...player.cache.values()].reduce((sum, chunk) => sum + chunk.result.duration, 0) <= 60,
  );
});

await test('Prepare book runs alongside cached playback; Cancel preparation leaves the playing source untouched', async (t) => {
  const doc = baseDoc(longText(60));
  doc.sections.push({
    id: 'next',
    title: 'Next',
    blocks: [{ id: 'next-body', kind: 'paragraph', text: longText(60, 'next') }],
  });
  immediate();
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  await player.play();
  const context = MockContext.instances.at(-1),
    nodes = [...context.started];
  let request;
  provider((_url, init) => {
    const gate = deferred();
    request = { ...gate, text: JSON.parse(init.body).text, signal: init.signal };
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise;
  });
  const preparation = player.prepareBook();
  await waitFor(() => request);
  context.advance(2);
  await settle();
  assert.equal(player.state.status, 'playing');
  assert.ok(player.state.word > 0);
  assert.ok(
    nodes.every((node) => !node.stopped),
    'starting preparation does not clear scheduled audio',
  );
  player.cancelPreparation();
  await preparation;
  assert.equal(request.signal.aborted, true);
  assert.equal(player.state.status, 'playing');
  await finishPlayback(player);
  assert.equal(player.state.word, 59);
  assert.equal(player.state.underflows, 0);
});

await test('preparing another outline unit during playback leaves the selected unit boundary intact', async (t) => {
  const doc = baseDoc(longText(60));
  doc.sections.push({
    id: 'next',
    title: 'Next',
    blocks: [{ id: 'next-body', kind: 'paragraph', text: longText(60, 'next') }],
  });
  immediate();
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  await player.play();
  const context = MockContext.instances.at(-1);
  context.advance(1);
  await player.prepareBook(1);
  assert.equal(context.state, 'running');
  assert.equal(player.state.status, 'playing');
  await finishPlayback(player);
  assert.equal(player.state.word, 59);
  assert.equal(player.state.underflows, 0);
  contiguous(context);
  assert.equal(player.canPlayPrepared(60), true);
  await player.play();
  await finishPlayback(player);
  assert.equal(player.state.word, 119);
});

await test('PHONEME_LIMIT splits exact phrases, commits complete source coverage, and never truncates remainder', async (t) => {
  const accepted = [],
    attempts = [];
  provider((_url, init) => {
    const text = JSON.parse(init.body).text,
      words = text.trim().split(/\s+/u);
    attempts.push(words.length);
    if (words.length > 17)
      return Response.json(
        { detail: 'PHONEME_LIMIT: model accepts at most 510 phonemes.' },
        { status: 422 },
      );
    accepted.push(text);
    return response(text);
  });
  const doc = baseDoc(longText(145));
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  assert.ok(attempts.some((count) => count > 17));
  assert.deepEqual(
    accepted.flatMap((text) => text.trim().split(/\s+/u)),
    indexDocument(doc).words.map((word) => word.text),
  );
  assert.equal(player.canPlayPrepared(144), true);
  await player.play(70);
  assert.equal(player.state.word, 70);
});

await test('Unicode, quotations and paragraph boundaries remain exact through preparation and an interior source start', async (t) => {
  const requests = immediate({ secondsPerWord: 0.2 }),
    doc = baseDoc('');
  doc.sections[0].blocks = [
    { id: 'cjk', kind: 'paragraph', text: '  “你好世界！” 后续文本。' },
    {
      id: 'quoted',
      kind: 'paragraph',
      text: '“Café 𐐀lpha,” said Zoë.\nPreserve the source punctuation.',
    },
    { id: 'long', kind: 'paragraph', text: longText(105) },
  ];
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  assert.equal(player.prepareState.status, 'ready');
  assert.ok(requests[0].text.startsWith('  “你好世界！”'));
  const whole = getTextRange(doc, player.index, 0, player.index.words.length).text;
  assert.equal(
    requests
      .map((item) => item.text)
      .join('')
      .replace(/\s/gu, ''),
    whole.replace(/\s/gu, ''),
  );
  const at = player.index.words.find((word) => word.text === '𐐀lpha,”').index;
  const count = requests.length;
  await player.play(at);
  assert.equal(player.state.word, at);
  assert.equal(requests.length, count);
});

await test('missing word timing fails, while unavailable storage permits explicitly session-only bounded audio', async (t) => {
  const requests = immediate({ timed: false });
  const player = create();
  t.after(() => player.dispose());
  await player.play();
  assert.equal(player.state.status, 'error');
  assert.match(player.state.error, /word timings/);
  assert.equal(MockContext.instances.at(-1).started.length, 0);
  assert.equal(requests.length, 1);
  const saved = globalThis.indexedDB;
  delete globalThis.indexedDB;
  try {
    immediate();
    const other = create();
    t.after(() => other.dispose());
    await other.play();
    assert.equal(other.state.status, 'playing');
    assert.match(other.state.storageWarning, /session/);
    assert.equal(other.savedChapter(0).persisted, false);
  } finally {
    globalThis.indexedDB = saved;
  }
});

await test('model revision changes cannot reuse old memory audio; native preflight/result disagreement never commits', async (t) => {
  const original = serverRevision;
  try {
    const doc = baseDoc('Alpha beta gamma.');
    const player = create(doc);
    t.after(() => player.dispose());
    immediate({ sample: 1000 });
    await player.play();
    player.pause();
    serverRevision = 'cadence-native-v1:' + 'b'.repeat(64);
    const changed = immediate({ sample: 7000 });
    await player.prepareChapter(0);
    await player.play();
    assert.equal(changed.length, 1);
    assert.equal(
      MockContext.instances.at(-1).started.at(-1).buffer.getChannelData(0)[0],
      7000 / 32768,
    );
    player.stop();
    const mismatch = create(baseDoc('Mismatch source.'));
    t.after(() => mismatch.dispose());
    immediate({ revision: original });
    await mismatch.play();
    assert.equal(mismatch.state.status, 'error');
    assert.match(mismatch.state.error, /model changed/);
    assert.equal(mismatch.canPlayPrepared(0), false);
  } finally {
    serverRevision = original;
  }
});

await test('clearing a book audio stops it, removes every revision, and preserves another book cache', async (t) => {
  immediate();
  const doc = baseDoc('Alpha beta.'),
    otherDoc = baseDoc('Other book.');
  const player = create(doc),
    other = create(otherDoc);
  t.after(() => {
    player.dispose();
    other.dispose();
  });
  await player.prepareChapter(0);
  await other.prepareChapter(0);
  await player.play();
  await player.clearPreparedAudio();
  assert.equal(player.canPlayPrepared(0), false);
  assert.equal(player.state.status, 'idle');
  await player.inspectPrepared(0);
  assert.equal(player.canPlayPrepared(0), false);
  other.load(otherDoc, indexDocument(otherDoc));
  await other.inspectPrepared(0);
  assert.equal(other.canPlayPrepared(0), true);
});

await test('system speech still consumes real boundary events without using prepared-model timing', async (t) => {
  const player = create();
  t.after(() => player.dispose());
  player.configure({ mode: 'system' });
  await player.play(3);
  const utterance = speechSynthesis.utterances.at(-1);
  utterance.onboundary({ name: 'sentence', charIndex: 0, elapsedTime: 0 });
  assert.notEqual(player.state.timing, 'Voice word boundaries');
  utterance.onboundary({
    name: 'word',
    charIndex: utterance.text.indexOf('six.'),
    elapsedTime: 1.2,
  });
  assert.equal(player.state.word, 5);
  assert.equal(player.state.timing, 'Voice word boundaries');
});

await test('chapter elapsed crosses slices, follows exact paused seeks, and resets only at chapter boundaries', async (t) => {
  const requests = immediate(),
    doc = baseDoc(longText(100));
  doc.sections.push({
    id: 'second',
    title: 'Second',
    blocks: [{ id: 'second-body', kind: 'paragraph', text: longText(100, 'next') }],
  });
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareBook();
  const generated = requests.length;
  await player.play();
  const context = MockContext.instances.at(-1);
  context.advance(13);
  await settle();
  assert.ok(
    player.state.elapsed < 2,
    'internal slice position remains available for seek calculations',
  );
  assert.ok(
    player.state.chapterElapsed > 12 && player.state.chapterElapsed < 14,
    'visible time continues across the12second slice boundary',
  );
  player.pause();
  const time = player.state.chapterElapsed;
  context.advance(20);
  assert.equal(player.state.chapterElapsed, time);
  player.skip(-5);
  assert.equal(player.state.word, 15);
  assert.equal(player.state.chapterElapsed, 7.5);
  await player.play();
  assert.equal(requests.length, generated);
  assert.equal(player.state.chapterElapsed, 7.5);
  player.seek(145);
  assert.equal(
    player.state.chapterElapsed,
    22.5,
    'a paused source seek uses the target chapter real timestamp',
  );
  await player.play();
  await finishPlayback(player);
  assert.equal(
    player.state.chapterElapsed,
    50,
    'chapter ending reports the actual full saved duration',
  );
});

await test('Prepare book during listening prioritizes following chapters then includes earlier unprepared source', async (t) => {
  const requests = immediate(),
    doc = baseDoc('');
  doc.sections = ['earlier', 'current', 'following'].map((name, i) => ({
    id: name,
    title: name,
    blocks: [{ id: `body-${i}`, kind: 'paragraph', text: longText(10, name) }],
  }));
  const player = create(doc);
  t.after(() => player.dispose());
  await player.play(10);
  const context = MockContext.instances.at(-1);
  const started = [...context.started];
  await player.prepareBook();
  assert.deepEqual(
    requests.map((request) => request.text.trim().split(/\s/u)[0]),
    ['current0', 'following0', 'earlier0'],
  );
  assert.ok(started.every((node) => !node.stopped));
  for (const word of [0, 10, 20]) assert.equal(player.canPlayPrepared(word), true);
  await finishPlayback(player);
  assert.equal(player.state.word, 19);
  assert.equal(player.state.underflows, 0);
  contiguous(context);
});

await test('an old partial inspection cannot remove a chapter completed by resumed preparation', async (t) => {
  const doc = baseDoc(longText(120)),
    requests = [];
  let hold = true;
  provider((_url, init) => {
    const text = JSON.parse(init.body).text;
    requests.push(text);
    if (hold && requests.length === 2)
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener(
          'abort',
          () => reject(new DOMException('Canceled', 'AbortError')),
          { once: true },
        ),
      );
    return Promise.resolve(response(text));
  });
  const player = create(doc);
  t.after(() => player.dispose());
  const partial = player.prepareChapter(0);
  await waitFor(() => requests.length === 2);
  player.cancelPreparation();
  await partial;
  const original = Blob.prototype.arrayBuffer,
    gate = deferred();
  let hit = false;
  Blob.prototype.arrayBuffer = function () {
    if (!hit && this.size === 12) {
      hit = true;
      return gate.promise.then(() => original.call(this));
    }
    return original.call(this);
  };
  try {
    const inspection = player.inspectPrepared(0);
    await waitFor(() => hit);
    hold = false;
    await player.prepareChapter(0);
    assert.equal(player.canPlayPrepared(119), true);
    gate.resolve();
    await inspection;
    assert.equal(
      player.canPlayPrepared(119),
      true,
      'late incomplete metadata must not delete the newer complete attachment',
    );
    provider(() => {
      throw new Error('Completed cached playback must not regenerate source.');
    });
    await player.play();
    await finishPlayback(player);
    assert.equal(player.state.underflows, 0);
  } finally {
    gate.resolve();
    Blob.prototype.arrayBuffer = original;
  }
});

await test('an attached prepared native chapter replays with its saved revision after the companion disconnects', async (t) => {
  const requests = immediate(),
    player = create(baseDoc('Alpha beta gamma.'));
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  assert.equal(requests.length, 1);
  const chapter = [...player.prepared.values()][0];
  assert.equal(player.canPlayPrepared(1), true);
  let connectionAttempts = 0;
  globalThis.fetch = () => {
    connectionAttempts++;
    throw new Error('Native companion is stopped.');
  };
  await player.play(1);
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(player.state.word, 1);
  assert.equal(connectionAttempts, 0, 'validated saved replay needs no model connection');
  assert.equal([...player.prepared.values()][0].synthesisIdentity, chapter.synthesisIdentity);
  await finishPlayback(player);
  assert.equal(player.state.underflows, 0);
});

await test('missing cached audio requires a fresh native identity before any replacement synthesis', async (t) => {
  const { removePreparedChapter } = await import('../lib/reader/prepared-audio.ts');
  const oldRevision = serverRevision,
    player = create(baseDoc('Revalidate this source.'));
  t.after(() => player.dispose());
  try {
    immediate();
    await player.prepareChapter(0);
    const old = [...player.prepared.values()][0];
    await removePreparedChapter(old.key);
    assert.equal(player.canPlayPrepared(0), true, 'fixture leaves the old attachment in memory');
    serverRevision = 'cadence-native-v1:' + 'c'.repeat(64);
    immediate({ revision: oldRevision });
    await player.play();
    assert.equal(player.state.status, 'error');
    assert.match(player.state.error, /model changed/);
    assert.equal(
      MockContext.instances.at(-1).started.length,
      0,
      'missing saved data cannot authorize new audio under the stale revision',
    );
    const fresh = immediate();
    await player.play();
    assert.equal(player.state.status, 'playing');
    assert.equal(fresh.length, 1);
    assert.notEqual([...player.prepared.values()][0].synthesisIdentity, old.synthesisIdentity);
  } finally {
    serverRevision = oldRevision;
  }
});

function outlinedBlocks(texts) {
  const doc = baseDoc('');
  doc.sections[0].blocks = texts.map((text, i) => ({
    id: `unit-body-${i}`,
    kind: 'paragraph',
    text,
  }));
  doc.outline = texts.map((_, i) => ({
    id: `unit-nav-${i}`,
    title: `Unit ${i + 1}`,
    section: 0,
    block: i,
    offset: 0,
    depth: 0,
  }));
  return doc;
}

await test('unit preparation inside a partial physical section queues independently from saved-unit playback', async (t) => {
  immediate();
  const updates = [],
    doc = outlinedBlocks([longText(20, 'a'), longText(90, 'b'), longText(15, 'c')]);
  const player = create(
    doc,
    () => {},
    (state) => updates.push(state),
  );
  t.after(() => player.dispose());
  const units = getReadingUnits(doc, player.index);
  await player.queueUnit(units[0]);
  assert.equal(player.savedChapter(0).complete, false);
  assert.equal(player.canPlayPrepared(0), true, 'ready is scoped to the natural unit');
  assert.equal(player.canPlayPrepared(20), false);
  let request;
  provider((_url, init) => {
    const gate = deferred();
    request = { ...gate, text: JSON.parse(init.body).text, signal: init.signal };
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise;
  });
  const background = player.queueUnit(units[1]);
  await waitFor(() => request);
  const queued = player.queueUnit(units[2]);
  assert.equal(updates.at(-1).units.find((unit) => unit.id === units[2].id).status, 'queued');
  const generated = player.state.synthesisRequests;
  await player.play(units[0].start);
  const context = MockContext.instances.at(-1);
  assert.equal(player.state.synthesisRequests, generated, 'saved playback issues no new inference');
  assert.equal(request.signal.aborted, false, 'Play preserves independent preparation');
  context.advance(1);
  assert.equal(player.state.status, 'playing');
  assert.ok(player.state.word > 0);
  player.cancelUnit(units[2].id);
  await queued;
  assert.equal(
    request.signal.aborted,
    false,
    'canceling a queued unit does not abort active preparation',
  );
  player.cancelUnit(units[1].id);
  await background;
  assert.equal(request.signal.aborted, true);
  assert.equal(player.state.status, 'playing');
  await finishPlayback(player);
  assert.equal(player.state.word, 19);
  assert.equal(player.state.underflows, 0);
  assert.equal(player.state.synthesisRequests, generated);
});

await test('foreground demand takes the serial inference lane before the next background phrase', async (t) => {
  const requests = [];
  let inFlight = 0,
    peak = 0;
  provider((_url, init) => {
    const gate = deferred();
    requests.push({ ...gate, text: JSON.parse(init.body).text, signal: init.signal });
    inFlight++;
    peak = Math.max(peak, inFlight);
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise.finally(() => inFlight--);
  });
  const doc = outlinedBlocks([longText(40, 'a'), longText(100, 'b')]),
    player = create(doc);
  t.after(() => player.dispose());
  const units = getReadingUnits(doc, player.index),
    background = player.queueUnit(units[1]);
  await waitFor(() => requests.length === 1);
  assert.ok(requests[0].text.startsWith('b0'));
  const playing = player.play(units[0].start);
  await waitFor(() => player.inferenceJobs.some((job) => job.priority === 10));
  requests[0].resolve(response(requests[0].text));
  await waitFor(() => requests.length === 2);
  assert.ok(requests[1].text.startsWith('a0'), 'the first foreground phrase runs next');
  requests[1].resolve(response(requests[1].text));
  await playing;
  await waitFor(() => requests.length === 3);
  assert.ok(
    requests[2].text.startsWith('a10'),
    'the decode interval does not let queued background work take a needed playback slot',
  );
  requests[2].resolve(response(requests[2].text));
  await waitFor(() => requests.length === 4);
  assert.ok(
    requests[3].text.startsWith('b60'),
    'background work resumes once playback has its reserve',
  );
  player.cancelUnit(units[1].id);
  await background;
  assert.equal(peak, 1, 'only one synthesis request ever runs at a time');
  assert.equal(player.unitStates.get(units[1].id).status, 'partial');
  assert.equal(
    player.unitStates.get(units[1].id).completed,
    60,
    'cancel retains completed background audio',
  );
  await finishPlayback(player);
  assert.equal(player.state.word, 39);
  assert.equal(player.state.underflows, 0);
});

await test('progressive Play from an uncached middle word keeps a cumulative measured clock', async (t) => {
  immediate();
  const player = create(baseDoc(longText(120))),
    states = [];
  t.after(() => player.dispose());
  player.notify = (state) => states.push(state);
  await player.play(30);
  await finishPlayback(player);
  const times = states
    .filter((state) => ['playing', 'ended'].includes(state.status))
    .map((state) => state.chapterElapsed)
    .filter(Number.isFinite);
  for (let i = 1; i < times.length; i++)
    assert.ok(times[i] + 1e-8 >= times[i - 1], `clock regressed ${times[i - 1]} to ${times[i]}`);
  assert.equal(player.state.chapterElapsed, 45, '90 generated words at .5 seconds each');
  assert.equal(player.state.word, 119);
});

await test('paused timed skip uses a saved natural unit inside an incomplete physical section', async (t) => {
  const requests = immediate(),
    doc = baseDoc(longText(100));
  const index = indexDocument(doc);
  doc.outline = [0, 10, 30].map((word, i) => ({
    id: `nav-${i}`,
    title: `Unit ${i}`,
    section: 0,
    block: 0,
    offset: index.words[word].start,
    depth: 0,
  }));
  const player = create(doc);
  t.after(() => player.dispose());
  const unit = getReadingUnits(doc, player.index)[1];
  await player.queueUnit(unit);
  const generated = requests.length;
  assert.equal(player.savedChapter(0).complete, false);
  assert.equal(player.canPlayPrepared(12), true);
  player.seek(12);
  player.skip(5);
  assert.equal(player.state.word, 22);
  assert.equal(player.state.chapterElapsed, 6);
  player.skip(-5);
  assert.equal(player.state.word, 12);
  assert.equal(player.state.chapterElapsed, 1);
  assert.equal(requests.length, generated);
});

await test('a delayed outline cache inspection cannot attach another voice after a model selection change', async (t) => {
  immediate();
  const player = create(baseDoc('Alpha beta gamma.'));
  t.after(() => player.dispose());
  const units = getReadingUnits(player.doc, player.index);
  await player.queueUnit(units[0]);
  const identity = player.synthesisIdentity.bind(player),
    gate = deferred();
  let waiting = false;
  player.synthesisIdentity = async (config, signal) => {
    const revision = await identity(config, signal);
    if (!waiting) {
      waiting = true;
      await gate.promise;
    }
    return revision;
  };
  const inspecting = player.inspectUnits(units);
  await waitFor(() => waiting);
  player.configure({ voice: 'af_bella' });
  gate.resolve();
  await inspecting;
  assert.equal(player.canPlayPrepared(0), false);
  assert.equal(player.savedChapter(0), undefined);
  assert.equal(player.unitStates.get(units[0].id).status, 'idle');
});

await test('a canceled old Play cannot overwrite a newer voice playback identity', async (t) => {
  const requests = immediate(),
    doc = baseDoc('Alpha beta gamma.'),
    player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  player.load(doc, indexDocument(doc));
  const identity = player.synthesisIdentity.bind(player),
    gate = deferred();
  let waiting = false;
  player.synthesisIdentity = async (config, signal) => {
    const revision = await identity(config, signal);
    if (config.voice === 'af_heart' && !waiting) {
      waiting = true;
      await gate.promise;
    }
    return revision;
  };
  const old = player.play();
  await waitFor(() => waiting);
  player.configure({ voice: 'af_bella' });
  await waitFor(() => player.state.status === 'playing');
  const current = player.playbackRevision;
  assert.ok(current.includes('af_bella'));
  gate.resolve();
  await old;
  assert.equal(player.settings.voice, 'af_bella');
  assert.equal(player.playbackRevision, current);
  assert.ok(player.savedChapter(0).synthesisIdentity.includes('af_bella'));
  assert.equal(requests.length, 2);
});

await test('a quota failure still permits a complete session unit and zero-inference same-session replay', async (t) => {
  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
    if (mode === 'readwrite') throw new DOMException('Quota rejected.', 'QuotaExceededError');
    return original.call(this, stores, mode, ...args);
  };
  const requests = immediate(),
    doc = outlinedBlocks([longText(20, 'a'), longText(20, 'b')]),
    player = create(doc);
  t.after(async () => {
    player.dispose();
    IDBDatabase.prototype.transaction = original;
    await removePreparedDocument(doc.id);
  });
  const unit = getReadingUnits(doc, player.index)[0];
  await player.queueUnit(unit);
  assert.equal(player.unitStates.get(unit.id).status, 'ready');
  assert.equal(player.unitStates.get(unit.id).persisted, false);
  const count = requests.length;
  assert.equal(player.canPlayPrepared(unit.start), true);
  await player.play(unit.start);
  await finishPlayback(player);
  assert.equal(requests.length, count);
  assert.equal(player.state.underflows, 0);
  assert.match(player.state.storageWarning, /session/);
  player.load(doc, indexDocument(doc));
  await player.inspectUnits(getReadingUnits(doc, player.index));
  assert.equal(
    player.canPlayPrepared(unit.start),
    true,
    'reopening in the same browser session retains the bounded buffer',
  );
  assert.equal(player.unitStates.get(unit.id).persisted, false);
});

await test('a progressive unit larger than the session cap releases consumed passages and retains its cumulative clock', async (t) => {
  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
    if (mode === 'readwrite') throw new DOMException('Quota rejected.', 'QuotaExceededError');
    return original.call(this, stores, mode, ...args);
  };
  const requests = immediate({ sampleRate: 192000 }),
    doc = baseDoc(longText(160)),
    player = create(doc),
    states = [];
  player.notify = (state) => {
    states.push(state);
    assert.ok(preparedSessionUsage().bytes <= PREPARED_SESSION_MAX_BYTES);
  };
  t.after(async () => {
    player.dispose();
    IDBDatabase.prototype.transaction = original;
    await removePreparedDocument(doc.id);
  });
  await player.play();
  await finishPlayback(player);
  assert.equal(player.state.word, 159);
  assert.equal(player.state.chapterElapsed, 80);
  assert.equal(player.state.underflows, 0);
  assert.ok(
    160 * 0.5 * 192000 * 2 > PREPARED_SESSION_MAX_BYTES,
    'fixture exceeds the entire session buffer',
  );
  assert.ok(preparedSessionUsage().bytes <= PREPARED_SESSION_MAX_BYTES);
  assert.equal(
    player.canPlayPrepared(0),
    false,
    'consumed evicted audio cannot remain Ready for replay',
  );
  const times = states
    .filter((state) => ['playing', 'ended'].includes(state.status))
    .map((state) => state.chapterElapsed)
    .filter(Number.isFinite);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] + 1e-8 >= times[i - 1]);
  assert.deepEqual(
    requests.flatMap((request) => request.text.trim().split(/\s+/u)),
    indexDocument(doc).words.map((word) => word.text),
  );
});

await test('preparing a unit beyond session capacity stops honestly and preserves its completed partial buffer', async (t) => {
  const original = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (stores, mode, ...args) {
    if (mode === 'readwrite') throw new DOMException('Quota rejected.', 'QuotaExceededError');
    return original.call(this, stores, mode, ...args);
  };
  immediate({ sampleRate: 192000 });
  const doc = baseDoc(longText(160)),
    player = create(doc),
    unit = getReadingUnits(doc, player.index)[0];
  t.after(async () => {
    player.dispose();
    IDBDatabase.prototype.transaction = original;
    await removePreparedDocument(doc.id);
  });
  await player.queueUnit(unit);
  const state = player.unitStates.get(unit.id);
  assert.equal(state.status, 'error');
  assert.match(state.error, /16 MiB session audio buffer is full/);
  assert.equal(state.completed, 60);
  assert.equal(state.persisted, false);
  assert.equal(player.canPlayPrepared(0), false);
  assert.equal(player.savedChapter(0).parts[0].start, 0);
  assert.equal(player.savedChapter(0).parts[0].end, 60);
  assert.ok(preparedSessionUsage().bytes <= PREPARED_SESSION_MAX_BYTES);
});

await test('silent PCM is not Playing or an underflow; retry retains the exact requested prose word', async (t) => {
  const fixture = JSON.parse(
    readFileSync(new URL('./fixtures/speech-integrity.json', import.meta.url), 'utf8'),
  );
  const doc = baseDoc(fixture.passages[0].text);
  const player = create(doc);
  t.after(() => player.dispose());
  const states = [];
  player.notify = (state) => states.push(state);
  immediate({ sample: 0 });
  await player.play(5);
  assert.equal(player.state.status, 'error');
  assert.equal(player.state.word, 5);
  assert.equal(player.state.underflows, 0);
  assert.match(player.state.error, /silent PCM/);
  assert.equal(player.state.buffer.status, 'unavailable');
  assert.equal(player.audio.count, 0);
  assert.equal(
    states.some((state) => state.status === 'playing'),
    false,
  );
  assert.equal(player.canPlayPrepared(5), false, 'invalid PCM is not committed as ready');
  const retried = immediate();
  await player.play();
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(player.state.word, 5);
  assert.ok(retried[0].text.startsWith(player.index.words[5].text));
  assert.ok(player.state.buffer.contiguous.start === 5);
});

await test('decoded transport silence is rejected independently of valid cached generation audio', async (t) => {
  const requests = immediate();
  const player = create(baseDoc('The river was quiet. The trees were still.'));
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  const count = requests.length;
  const original = MockContext.prototype.decodeAudioData;
  MockContext.prototype.decodeAudioData = async function (bytes) {
    const buffer = await original.call(this, bytes);
    buffer.getChannelData(0).fill(0);
    return buffer;
  };
  t.after(() => {
    MockContext.prototype.decodeAudioData = original;
  });
  await player.play(2);
  assert.equal(player.state.status, 'error');
  assert.equal(player.state.word, 2);
  assert.match(player.state.error, /silent PCM/);
  assert.equal(player.state.underflows, 0);
  assert.equal(requests.length, count, 'the failure occurs after a saved payload was read');
  MockContext.prototype.decodeAudioData = original;
  await player.play();
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(player.state.word, 2);
  assert.equal(requests.length, count, 'retry reuses intact original saved PCM');
});

await test('a suspended AudioContext is loading rather than Playing despite a decoded reserve', async (t) => {
  immediate();
  const player = create(baseDoc('The river was quiet. The trees were still.'));
  t.after(() => player.dispose());
  await player.play();
  const context = MockContext.instances.at(-1);
  context.advance(0.2);
  const word = player.state.word;
  await context.suspend();
  animationFrame();
  assert.equal(player.state.status, 'loading');
  assert.equal(player.state.timing, 'Audio suspended');
  assert.ok(player.state.bufferedSeconds > 0);
  assert.equal(player.state.buffer.status, 'ready');
  assert.equal(player.state.buffer.pendingWord, undefined);
  assert.equal(player.state.underflows, 0, 'audio suspension is not an empty-buffer stall');
  context.advance(10);
  assert.equal(player.state.word, word);
  player.pause();
  await player.play();
  assert.equal(player.state.status, 'playing');
  assert.equal(player.state.word, word);
});

await test('legacy silent cached PCM is removed only for its interval and retry regenerates the held source location', async (t) => {
  immediate();
  const doc = baseDoc(longText(120));
  const player = create(doc);
  t.after(() => player.dispose());
  await player.prepareChapter(0);
  const chapter = [...player.prepared.values()][0];
  assert.equal(chapter.parts.length, 2);
  const [bad, good] = chapter.parts;
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('cadence-prepared-chunks-v1', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  t.after(() => db.close());
  const record = await new Promise((resolve, reject) => {
    const request = db.transaction('chunks', 'readonly').objectStore('chunks').get(bad.key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const bytes = new Uint8Array(await record.audio.arrayBuffer());
  bytes.fill(0, 44);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  const legacy = { ...chapter, parts: [{ ...bad, sha256: hash }, good] };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['chapters', 'chunks'], 'readwrite');
    tx.objectStore('chapters').put(legacy);
    tx.objectStore('chunks').put({ ...record, audio: new Blob([bytes], { type: 'audio/wav' }) });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  player.load(doc, indexDocument(doc));
  provider(() => {
    throw new Error('Controlled unavailable model during repair');
  });
  await player.play(5);
  assert.equal(player.state.status, 'error');
  assert.equal(player.state.word, 5);
  assert.match(player.state.cacheRecovery.reason, /silent PCM/);
  assert.equal(player.state.cacheRecovery.start, 0);
  assert.equal(player.state.cacheRecovery.end, 60);
  assert.ok(player.savedChapter(0).parts.some((part) => part.key === good.key));
  assert.equal(
    player.savedChapter(0).parts.some((part) => part.key === bad.key),
    false,
  );
  const requests = immediate();
  await player.play();
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(player.state.word, 5);
  assert.ok(requests[0].text.startsWith('word5'));
  assert.equal(
    player.savedChapter(0).parts.find((part) => part.key === good.key).sha256,
    good.sha256,
  );
  assert.equal(player.state.underflows, 0);
});

await test('separate source buffer tracks survive cached seek, uncached failure and retry without losing the requested word', async (t) => {
  const requests = [];
  provider((_url, init) => {
    const gate = deferred();
    requests.push({ ...gate, text: JSON.parse(init.body).text, signal: init.signal });
    init.signal.addEventListener(
      'abort',
      () => gate.reject(new DOMException('Canceled', 'AbortError')),
      { once: true },
    );
    return gate.promise;
  });
  const player = create(baseDoc(longText(120)));
  t.after(() => player.dispose());
  const high = player.play(80);
  await waitFor(() => requests.length === 1);
  requests[0].resolve(response(requests[0].text));
  await high;
  await waitFor(() => requests.length === 2);
  player.pause();
  await settle();
  const low = player.play(0);
  await waitFor(() => requests.length === 3);
  requests[2].resolve(response(requests[2].text));
  await low;
  await waitFor(() => requests.length === 4);
  assert.deepEqual(player.state.buffer.contiguous, { start: 0, end: 10 });
  assert.deepEqual(player.state.buffer.cached, [{ start: 80, end: 90 }]);
  player.pause();
  await settle();
  const count = requests.length;
  const cached = player.play(84);
  await cached;
  assert.equal(player.state.word, 84);
  assert.deepEqual(player.state.buffer.contiguous, { start: 84, end: 90 });
  assert.ok(player.state.buffer.cached.some((range) => range.start === 0 && range.end === 10));
  assert.ok(
    requests.slice(count).every((request) => !request.text.startsWith('word84')),
    'cached word requires no replacement synthesis',
  );
  await waitFor(() => requests.length > count);
  player.pause();
  await settle();
  const before = requests.length;
  const missing = player.play(50);
  assert.equal(player.state.word, 50);
  assert.equal(player.state.buffer.status, 'pending');
  assert.equal(player.state.buffer.pendingWord, 50);
  assert.equal(player.state.buffer.contiguous, undefined);
  await waitFor(() => requests.length === before + 1);
  requests.at(-1).reject(new Error('Controlled model failure at word50'));
  await missing;
  assert.equal(player.state.status, 'error');
  assert.equal(player.state.word, 50);
  const again = player.play();
  await waitFor(() => requests.length === before + 2);
  assert.ok(requests.at(-1).text.startsWith('word50'));
  requests.at(-1).resolve(response(requests.at(-1).text));
  await again;
  assert.equal(player.state.word, 50);
  assert.equal(player.state.buffer.status, 'ready');
  assert.deepEqual(player.state.buffer.contiguous, { start: 50, end: 60 });
  assert.equal(player.state.elapsedOriginWord, 50);
});

await test('45c94dd browser audio cache identity survives diagnostic changes and replays without loading a model', async (t) => {
  const baseline = JSON.parse(
    readFileSync(new URL('./fixtures/browser-cache-45c94dd.json', import.meta.url), 'utf8'),
  );
  const manifest = JSON.parse(
    readFileSync(new URL('../public/models/kokoro/manifest.json', import.meta.url), 'utf8'),
  );
  const worker = readFileSync(
    new URL('../public/voice-runtime/cadence-voice-worker.js', import.meta.url),
  );
  assert.equal(createHash('sha256').update(worker).digest('hex'), baseline.runtimeSha256);
  assert.equal(manifest.runtime.sha256, baseline.runtimeSha256);
  const previous = { window: globalThis.window, Worker: globalThis.Worker };
  globalThis.window = { isSecureContext: true, caches: {} };
  globalThis.Worker = class {
    constructor() {
      throw new Error('A saved replay must not load an inference worker.');
    }
  };
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  });
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    assert.equal(
      String(url),
      '/models/kokoro/manifest.json',
      'replay only reads model identity, never weights or synthesis',
    );
    return Response.json(manifest);
  };
  assert.equal(
    await getBrowserVoiceIdentity({ model: baseline.model, voice: baseline.voice }),
    baseline.browserSynthesisIdentity,
  );
  const doc = baseDoc('Alice was beginning to get very tired of sitting by her sister.');
  const player = create(doc);
  t.after(() => player.dispose());
  player.configure({ mode: 'browser', model: baseline.model, voice: baseline.voice });
  const selection = JSON.stringify([
    'browser',
    'http://127.0.0.1:8765',
    baseline.model,
    baseline.voice,
    '',
  ]);
  const revision = JSON.stringify([
    'cadence-chapter-phrases-v1',
    selection,
    baseline.browserSynthesisIdentity,
    'synthesis-speed-1',
  ]);
  const chapter = await openPreparedChapter(player.identity(0, revision));
  const range = getTextRange(doc, player.index, 0, player.index.words.length);
  const payload = await response(range.text).json();
  await commitPreparedPart(chapter, {
    start: 0,
    end: player.index.words.length,
    charOffset: 0,
    text: range.text,
    wordOffsets: range.wordOffsets,
    result: {
      audio: new Blob([Buffer.from(payload.audioBase64, 'base64')], { type: 'audio/wav' }),
      duration: payload.duration,
      model: payload.model,
      timing: payload.timing,
      timings: payload.timings,
    },
  });
  await player.play(3);
  assert.equal(player.state.status, 'playing', player.state.error);
  assert.equal(player.state.word, 3);
  assert.equal(player.state.synthesisRequests ?? 0, 0);
  assert.equal(player.playbackRevision, revision);
  assert.deepEqual(requests, ['/models/kokoro/manifest.json']);
});

globalThis.fetch = originalFetch;
