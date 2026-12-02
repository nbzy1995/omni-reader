/** Controlled wall/audio clocks, real IndexedDB records and small PCM fixtures.
 * No model performance, browser scheduling or audible-quality claims. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { IDBFactory, IDBDatabase } from 'fake-indexeddb';
import { ReaderPlayback } from '../lib/reader/playback.ts';
import { indexDocument } from '../lib/reader/documents.ts';

const drain = () => new Promise((resolve) => setImmediate(resolve));
const revision = 'cadence-native-v1:' + 'c'.repeat(64);
let nextDocument = 0;
const source = (words) => ({
  id: `saved-buffer-source-${++nextDocument}`,
  title: 'Paced source',
  author: '',
  format: 'text',
  importedAt: 0,
  warnings: [],
  sections: [
    {
      id: 'chapter',
      title: 'Chapter',
      blocks: [
        {
          id: 'body',
          kind: 'paragraph',
          text: Array.from({ length: words }, (_, i) => `word${i}`).join('  '),
        },
      ],
    },
  ],
});
function wavResponse(text, secondsPerWord) {
  const words = [...text.matchAll(/\S+/gu)];
  const rate = 8000,
    frames = Math.round(words.length * secondsPerWord * rate);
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
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, frames * 2, true);
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 3000, true);
  return Response.json({
    sourceText: text,
    audioBase64: Buffer.from(bytes).toString('base64'),
    mimeType: 'audio/wav',
    duration: frames / rate,
    timings: words.map((word, i) => ({
      start: i * secondsPerWord,
      end: (i + 1) * secondsPerWord,
      charStart: word.index,
      charEnd: word.index + word[0].length,
    })),
    timing: 'model',
    model: 'fixed-kokoro',
    synthesisIdentity: revision,
  });
}

function simulation(
  t,
  { generation = () => 0.1, secondsPerWord = 0.5, render = false, response = wavResponse } = {},
) {
  let now = 0,
    id = 0,
    inFlight = 0,
    maxInFlight = 0,
    immediateJobs = 0,
    peakDecodedSeconds = 0;
  let savedReadDelay;
  const savedReads = [],
    delayedBlobs = new WeakSet(),
    savedHeaders = new WeakSet();
  const timers = new Map(),
    frames = new Map(),
    contexts = [],
    requests = [],
    states = [],
    descriptors = new Map();
  const patch = (object, name, value) => {
    const key = [object, name];
    descriptors.set(key, Object.getOwnPropertyDescriptor(object, name));
    Object.defineProperty(object, name, { configurable: true, writable: true, value });
  };
  const trackImmediate = async (promise) => {
    immediateJobs++;
    try {
      return await promise;
    } finally {
      immediateJobs--;
    }
  };
  patch(globalThis, 'indexedDB', new IDBFactory());
  // Settle actual crypto, Blob and fake-IDB work before advancing virtual time.
  // Only explicit fixture delays consume virtual seconds.
  const originalTransaction = IDBDatabase.prototype.transaction;
  patch(IDBDatabase.prototype, 'transaction', function (...args) {
    const tx = originalTransaction.apply(this, args);
    immediateJobs++;
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        immediateJobs--;
      }
    };
    tx.addEventListener('complete', finish, { once: true });
    tx.addEventListener('abort', finish, { once: true });
    return tx;
  });
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  patch(crypto.subtle, 'digest', (...args) => trackImmediate(originalDigest(...args)));
  const originalSlice = Blob.prototype.slice;
  patch(Blob.prototype, 'slice', function (...args) {
    const result = originalSlice.apply(this, args);
    const wholePassageBytes = 44 + Math.round(60 * secondsPerWord * 8000) * 2;
    // audioInfo reads the RIFF header before it can expose a stored passage.
    // Gate that actual first read rather than the later cropped playback Blob.
    if (
      savedReadDelay &&
      this.size === wholePassageBytes &&
      args[0] === 0 &&
      args[1] === 12 &&
      !delayedBlobs.has(this)
    ) {
      delayedBlobs.add(this);
      savedHeaders.add(result);
    }
    return result;
  });
  const originalArrayBuffer = Blob.prototype.arrayBuffer;
  patch(Blob.prototype, 'arrayBuffer', async function () {
    // Delay the first header read of a saved passage. Cropped playback buffers
    // and subsequent reads stay immediate; no model work occurs on this path.
    if (savedHeaders.has(this)) {
      const read = { start: now, delay: savedReadDelay(savedReads.length), end: undefined };
      savedReads.push(read);
      if (read.delay > 0) await new Promise((resolve) => setTimeout(resolve, read.delay * 1000));
      read.end = now;
    }
    return trackImmediate(originalArrayBuffer.call(this));
  });
  patch(globalThis, 'setTimeout', (fn, delay = 0) => {
    const key = ++id;
    timers.set(key, { fn, at: now + Math.max(0, delay) / 1000 });
    return key;
  });
  patch(globalThis, 'clearTimeout', (key) => timers.delete(key));
  patch(globalThis, 'requestAnimationFrame', (fn) => {
    const key = ++id;
    frames.set(key, fn);
    return key;
  });
  patch(globalThis, 'cancelAnimationFrame', (key) => frames.delete(key));
  patch(performance, 'now', () => now * 1000);
  class Context {
    constructor() {
      this.currentTime = 0;
      this.sampleRate = 8000;
      this.state = 'suspended';
      this.destination = {};
      this.started = [];
      contexts.push(this);
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createBuffer(channels, length, sampleRate) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        duration: length / sampleRate,
        length,
        sampleRate,
        numberOfChannels: channels,
        getChannelData: (channel) => data[channel],
      };
    }
    async decodeAudioData(bytes) {
      const view = new DataView(bytes),
        buffer = this.createBuffer(1, view.getUint32(40, true) / 2, view.getUint32(24, true));
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(44 + i * 2, true) / 32768;
      return buffer;
    }
    createBufferSource() {
      const context = this;
      return {
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        stopped: false,
        fired: false,
        start(when, offset = 0) {
          this.when = when;
          this.offset = offset;
          this.scheduledAt = now;
          this.end = when + (this.buffer.duration - offset) / this.playbackRate.value;
          context.started.push(this);
        },
        stop() {
          this.stopped = true;
        },
      };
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
  }
  patch(globalThis, 'AudioContext', Context);
  patch(globalThis, 'fetch', (_url, init) => {
    if (!init?.body) return Promise.resolve(Response.json({ synthesisIdentity: revision }));
    const text = JSON.parse(init.body).text,
      words = [...text.matchAll(/\S+/gu)].length;
    const request = { text, words, start: now, signal: init.signal, completed: false };
    requests.push(request);
    inFlight++;
    maxInFlight = Math.max(inFlight, maxInFlight);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = () => {
        if (settled) return false;
        settled = true;
        inFlight--;
        init.signal.removeEventListener('abort', aborted);
        return true;
      };
      const timer = setTimeout(
        () => {
          if (finish()) {
            request.completed = true;
            request.end = now;
            resolve(response(text, secondsPerWord));
          }
        },
        generation(words, requests.length - 1) * 1000,
      );
      const aborted = () => {
        if (finish()) {
          clearTimeout(timer);
          reject(new DOMException('Cancelled', 'AbortError'));
        }
      };
      init.signal.addEventListener('abort', aborted, { once: true });
    });
  });
  const player = new ReaderPlayback((state) => states.push({ at: now, ...state }));
  player.configure({ mode: 'bridge', model: 'kokoro', voice: 'af_heart' });
  t.after(() => {
    player.dispose();
    for (const [[object, name], descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(object, name, descriptor);
      else delete object[name];
    }
  });
  async function flush() {
    for (let passes = 0; passes < 4 || immediateJobs; passes++) {
      if (passes > 10000) throw new Error('An immediate fixture operation did not settle.');
      await drain();
    }
    const decoded =
      player.audio?.entries.reduce((sum, entry) => sum + entry.buffer.duration, 0) || 0;
    peakDecodedSeconds = Math.max(peakDecodedSeconds, decoded);
  }
  async function advance(seconds) {
    await flush();
    const target = now + seconds;
    let steps = 0;
    while (now < target - 1e-8) {
      if (++steps > 20000) throw new Error('Simulation produced a timer loop.');
      let next = Math.min(target, now + 0.1);
      for (const timer of timers.values()) next = Math.min(next, Math.max(now, timer.at));
      for (const context of contexts)
        if (context.state === 'running')
          for (const node of context.started) {
            if (!node.stopped && !node.fired)
              next = Math.min(next, now + Math.max(0, node.end - context.currentTime));
          }
      const delta = next - now;
      now = next;
      for (const context of contexts) if (context.state === 'running') context.currentTime += delta;
      for (const context of contexts)
        if (context.state === 'running')
          for (const node of context.started) {
            if (!node.stopped && !node.fired && node.end <= context.currentTime + 1e-8) {
              node.fired = true;
              node.onended?.();
            }
          }
      for (const [key, timer] of [...timers])
        if (timer.at <= now + 1e-8 && timers.has(key)) {
          timers.delete(key);
          timer.fn();
        }
      if (render) {
        const callbacks = [...frames.values()];
        frames.clear();
        for (const callback of callbacks) callback();
      }
      await flush();
    }
  }
  async function until(condition, limit = 600) {
    const end = now + limit;
    await flush();
    while (!condition() && now < end) await advance(0.25);
    assert.ok(
      condition(),
      `Expected simulation state before ${limit} seconds; player=${player.state.status} ${player.state.error || ''}`,
    );
  }
  async function start(document, { prepared = true } = {}) {
    player.load(document, indexDocument(document));
    if (prepared) {
      let done = false;
      const preparing = player.prepareBook().finally(() => {
        done = true;
      });
      await until(() => done, 3000);
      await preparing;
    }
    let settled = false;
    const playing = player.play().finally(() => {
      settled = true;
    });
    await until(() => settled);
    await playing;
    assert.equal(player.state.status, 'playing', player.state.error);
  }
  return {
    player,
    requests,
    states,
    contexts,
    timers,
    savedReads,
    advance,
    until,
    start,
    flush,
    delaySavedReads: (delay) => {
      savedReadDelay = delay;
    },
    now: () => now,
    maxInFlight: () => maxInFlight,
    peakDecodedSeconds: () => peakDecodedSeconds,
  };
}

function firedNodes(sim) {
  return sim.contexts[0].started.filter((node) => node.fired);
}
function assertContiguous(nodes) {
  assert.ok(nodes.length > 2, 'the fixture crosses several scheduled buffer boundaries');
  for (let i = 1; i < nodes.length; i++)
    assert.ok(
      Math.abs(nodes[i].when - nodes[i - 1].end) < 1e-8,
      `saved boundary ${i} must be contiguous`,
    );
}
function assertSourceAndSamples(sim, document, secondsPerWord = 0.5) {
  assert.deepEqual(
    sim.requests
      .filter((request) => request.completed)
      .flatMap((request) => request.text.trim().split(/\s+/u)),
    indexDocument(document).words.map((word) => word.text),
  );
  const nodes = firedNodes(sim);
  assert.equal(
    nodes.reduce((sum, node) => sum + node.buffer.length - node.offset * node.buffer.sampleRate, 0),
    indexDocument(document).words.length * secondsPerWord * 8000,
  );
  assert.ok(
    nodes.every(
      (node) =>
        node.playbackRate.value === 1 &&
        node.buffer.getChannelData(0).every((sample) => sample === 3000 / 32768),
    ),
    'original fixture PCM is neither stretched nor padded with fabricated silence',
  );
  assert.equal(sim.player.settings.model, 'kokoro');
  assert.equal(sim.player.settings.voice, 'af_heart');
  assert.equal(sim.player.settings.rate, 1);
}

await test('explicit preparation finishes before first PCM; saved audio refills with no animation frames', async (t) => {
  const sim = simulation(t, { generation: (words) => words * 0.65 });
  const document = source(240);
  await sim.start(document);
  const count = sim.requests.length,
    first = sim.contexts[0].started[0];
  assert.equal(count, 4);
  assert.ok(
    first.scheduledAt >= sim.requests.at(-1).end,
    'the last source passage must be saved before the first buffer is scheduled',
  );
  assert.ok(
    first.scheduledAt >= 156,
    'a slower-than-playback model may require an honest preparation wait',
  );
  assert.equal(sim.maxInFlight(), 1);
  await sim.advance(125);
  assert.equal(sim.player.state.status, 'ended', sim.player.state.error);
  assert.equal(sim.player.state.underflows, 0);
  assert.equal(sim.requests.length, count, 'prepared playback never requests more synthesis');
  assertContiguous(firedNodes(sim));
  assertSourceAndSamples(sim, document);
  t.diagnostic(
    `Controlled preparation/background playback: ${JSON.stringify({ preparationSeconds: first.scheduledAt, underflows: sim.player.state.underflows, peakDecodedSeconds: sim.peakDecodedSeconds() })}`,
  );
});

await test('a long prepared chapter retains a bounded decoded window instead of its full PCM', async (t) => {
  const sim = simulation(t),
    document = source(480);
  await sim.start(document);
  const count = sim.requests.length;
  await sim.advance(245);
  assert.equal(sim.player.state.status, 'ended', sim.player.state.error);
  assert.equal(sim.player.state.word, 479);
  assert.equal(sim.player.state.underflows, 0);
  assert.ok(sim.peakDecodedSeconds() > 18, 'the fixture actually fills a playback reserve');
  assert.ok(
    sim.peakDecodedSeconds() <= 42,
    'decoded buffers stay bounded even as all 240 source seconds play',
  );
  assert.ok(sim.states.every((state) => (state.bufferedSeconds || 0) <= 30 + 1e-8));
  assert.equal(sim.requests.length, count);
  assertContiguous(firedNodes(sim));
  assertSourceAndSamples(sim, document);
});

await test('the saved-audio reserve absorbs delayed PCM reads without changing source samples or speed', async (t) => {
  const sim = simulation(t),
    document = source(240);
  await sim.start(document);
  const count = sim.requests.length;
  sim.delaySavedReads((index) => [0.25, 3, 1, 2][index % 4]);
  await sim.advance(135);
  assert.ok(
    sim.savedReads.length >= 4,
    'multiple saved passages must exercise the delayed read path',
  );
  assert.ok(sim.savedReads.every((read) => read.end >= read.start + read.delay - 1e-8));
  assert.equal(sim.player.state.status, 'ended', sim.player.state.error);
  assert.equal(sim.player.state.underflows, 0);
  assert.equal(sim.requests.length, count);
  assertContiguous(firedNodes(sim));
  assertSourceAndSamples(sim, document);
});

await test('pause stops saved-audio refills and resume continues without animation frames or synthesis', async (t) => {
  const sim = simulation(t),
    document = source(240);
  await sim.start(document);
  sim.delaySavedReads(() => 5);
  await sim.until(() => sim.savedReads.length > 0);
  assert.equal(sim.savedReads[0].end, undefined, 'pause happens during a pending saved PCM read');
  sim.player.pause();
  await sim.flush();
  const reads = sim.savedReads.length,
    requests = sim.requests.length,
    word = sim.player.state.word;
  const context = sim.contexts[0],
    clock = context.currentTime,
    scheduled = context.started.length;
  await sim.advance(30);
  assert.equal(sim.player.state.status, 'paused');
  assert.equal(context.currentTime, clock);
  assert.equal(sim.player.state.word, word);
  assert.equal(
    sim.savedReads.length,
    reads,
    'an old read completion cannot refill a paused player',
  );
  assert.equal(
    context.started.length,
    scheduled,
    'the canceled pending read cannot schedule stale PCM',
  );
  await sim.player.play();
  assert.equal(sim.player.state.word, word, 'resume retains the frozen source location');
  await sim.advance(140);
  assert.equal(sim.player.state.status, 'ended', sim.player.state.error);
  assert.equal(sim.player.state.underflows, 0);
  assert.ok(sim.savedReads.length > reads, 'background refill resumes');
  assert.equal(sim.requests.length, requests);
});

await test('a saved PCM read slower than the reserve records the real gap instead of hiding an underflow', async (t) => {
  const sim = simulation(t),
    document = source(240);
  await sim.start(document);
  const count = sim.requests.length;
  sim.delaySavedReads((index) => (index === 0 ? 30 : 0));
  await sim.advance(150);
  assert.equal(sim.player.state.status, 'ended', sim.player.state.error);
  assert.ok(sim.savedReads[0].end - sim.savedReads[0].start >= 30 - 1e-8);
  assert.ok(
    sim.player.state.underflows > 0,
    'genuine storage starvation must remain visible after recovery',
  );
  assert.ok(
    sim.states.some((state) => state.status === 'loading' && state.timing === 'Buffering…'),
  );
  const nodes = firedNodes(sim),
    gaps = nodes.slice(1).map((node, i) => node.when - nodes[i].end);
  assert.ok(
    gaps.some((gap) => gap > 1),
    'the injected read delay produces a real scheduled silence gap',
  );
  assert.equal(sim.requests.length, count);
  assertSourceAndSamples(sim, document);
  t.diagnostic(
    `Deliberate storage starvation: ${JSON.stringify({ underflows: sim.player.state.underflows, largestGapSeconds: Math.max(...gaps), delayedReadSeconds: sim.savedReads[0].delay })}`,
  );
});

await test('direct Play begins after the first phrase while fast inference fills the same bounded clock', async (t) => {
  const document = source(180),
    sim = simulation(t, { generation: (words) => words * 0.05, render: false });
  await sim.start(document, { prepared: false });
  const first = sim.contexts[0].started[0];
  assert.ok(sim.requests[0].words <= 16, 'the cold start requests a short source phrase');
  assert.ok(
    sim.requests
      .filter((request) => request.completed)
      .reduce((n, request) => n + request.words, 0) < 180,
    'Play does not await the entire unit',
  );
  await sim.until(() => sim.player.state.status === 'ended');
  assert.ok(first.scheduledAt < sim.requests.at(-1).end, 'generation and playback overlap');
  assert.equal(sim.player.state.underflows, 0);
  assert.equal(sim.maxInFlight(), 1);
  assert.equal(sim.player.state.synthesisRequests, sim.requests.length);
  assertContiguous(firedNodes(sim));
  assertSourceAndSamples(sim, document);
  assert.ok(sim.peakDecodedSeconds() <= 42);
});

await test('slow direct inference reports Buffering and resumes the exact source after the actual gap', async (t) => {
  const document = source(110),
    sim = simulation(t, { generation: (words) => words * 1.2, render: true });
  await sim.start(document, { prepared: false });
  await sim.until(() => sim.player.state.status === 'loading' && sim.player.state.underflows > 0);
  const heldWord = sim.player.state.word,
    heldElapsed = sim.player.state.chapterElapsed;
  assert.equal(sim.player.state.timing, 'Buffering…');
  await sim.advance(1);
  assert.equal(sim.player.state.status, 'loading');
  assert.equal(
    sim.player.state.word,
    heldWord,
    'highlight does not run ahead through an empty queue',
  );
  assert.equal(
    sim.player.state.chapterElapsed,
    heldElapsed,
    'speech clock does not advance through loading silence',
  );
  await sim.until(() => sim.player.state.status === 'ended');
  const nodes = firedNodes(sim);
  assert.ok(
    nodes.some((node, i) => i > 0 && node.when - nodes[i - 1].end > 1),
    'the fixture measures a real scheduled gap',
  );
  assert.ok(sim.player.state.underflows > 0);
  assert.equal(sim.maxInFlight(), 1);
  assertSourceAndSamples(sim, document);
});

await test('measured refill budgeting avoids the short-first-phrase underrun for an RTF 0.8 producer', async (t) => {
  const document = source(180);
  const sim = simulation(t, { generation: (words) => words * 0.4, render: true });
  await sim.start(document, { prepared: false });
  assert.ok(sim.requests[0].words <= 16);
  await sim.until(() => sim.player.state.status === 'ended');
  assert.equal(sim.player.state.underflows, 0);
  assert.ok(sim.requests[1].words < 16, 'the second request fits the measured first reserve');
  assert.equal(sim.maxInFlight(), 1);
  assert.ok(sim.peakDecodedSeconds() <= 42);
  assertContiguous(firedNodes(sim));
  assertSourceAndSamples(sim, document);
});

async function verifiedResponse(text, secondsPerWord) {
  const body = await wavResponse(text, secondsPerWord).json();
  const hash = (data) => createHash('sha256').update(data).digest('hex');
  body.timing = 'verified-passage';
  body.timings = [];
  body.passageFallback = {
    reason: 'word-alignment-unavailable',
    granularity: 'passage',
    charStart: 0,
    charEnd: text.length,
    verification: {
      method: 'independent-unprompted-asr-lexical-agreement',
      sourcePromptUsed: false,
      completeLexicalAgreement: true,
      sourceSha256: hash(text),
      audioSha256: hash(Buffer.from(body.audioBase64, 'base64')),
      pcmFloat32Sha256: 'e'.repeat(64),
      wordCount: [...text.matchAll(/\S+/gu)].length,
    },
  };
  return Response.json(body);
}

test('verified passage replay uses real audio time with a fixed source anchor and regenerates an exact-source interior seek without replacing saved audio', async (t) => {
  const sim = simulation(t, { response: verifiedResponse, render: true });
  const document = source(44);
  await sim.start(document);
  const chapter = [...sim.player.prepared.values()][0],
    original = structuredClone(chapter.parts);
  const generated = sim.requests.length;
  assert.equal(generated, 1);
  assert.equal(sim.player.state.timingGranularity, 'passage');
  assert.equal(sim.player.state.timing, 'Passage audio · no word timing');
  assert.equal(sim.player.canPlayPrepared(0), true);
  assert.equal(sim.player.canPlayPrepared(5), false, 'no cached exact word-start claim');
  assert.equal(sim.player.chapterTimeAtWord(5), undefined, 'no estimated prefix duration');
  await sim.advance(4);
  assert.equal(sim.player.state.word, 0, 'passage audio never animates fake word boundaries');
  sim.player.skip(5);
  assert.ok(sim.player.state.elapsed >= 8.9);
  assert.equal(sim.player.state.word, 0);
  assert.equal(sim.requests.length, generated, 'decoded audio-time seek does not synthesize');
  sim.player.seek(5, true);
  assert.equal(sim.player.state.word, 5);
  assert.equal(sim.player.state.status, 'loading');
  await sim.until(() => sim.player.state.status === 'playing');
  assert.ok(sim.requests[generated].text.startsWith('word5  word6'));
  assert.equal(sim.player.state.word, 5);
  assert.equal(sim.player.state.timingGranularity, 'passage');
  assert.deepEqual(
    [...sim.player.prepared.values()][0].parts,
    original,
    'exact-source overlay retains original saved passage',
  );
  assert.equal(sim.maxInFlight(), 1, 'seek and background preparation share one inference queue');
});

test('unverified interior seek fails closed at the selected word and explicit retry preserves both source and saved audio', async (t) => {
  let omit = false;
  const sim = simulation(t, {
    generation: () => 1,
    render: true,
    response: async (text, seconds) => {
      const response = await verifiedResponse(text, seconds);
      if (!omit) return response;
      const body = await response.json();
      body.passageFallback.verification.completeLexicalAgreement = false;
      return Response.json(body);
    },
  });
  await sim.start(source(20));
  const original = structuredClone([...sim.player.prepared.values()][0].parts);
  const before = sim.requests.length;
  omit = true;
  sim.player.seek(7, true);
  await sim.until(() => sim.requests.length > before);
  assert.equal(sim.player.state.status, 'loading');
  assert.equal(sim.player.state.buffer.pendingWord, 7);
  await sim.until(() => sim.player.state.status === 'error');
  assert.equal(sim.player.state.word, 7);
  assert.equal(sim.player.state.bufferedSeconds, 0);
  assert.match(sim.player.state.error, /verify the complete source/);
  assert.deepEqual([...sim.player.prepared.values()][0].parts, original);
  omit = false;
  const retry = sim.player.play();
  await sim.until(() => sim.player.state.status === 'playing');
  await retry;
  assert.ok(sim.requests.at(-1).text.startsWith('word7  word8'));
  assert.equal(sim.player.state.word, 7);
  assert.equal(sim.player.state.timingGranularity, 'passage');
  assert.deepEqual([...sim.player.prepared.values()][0].parts, original);
});

test('passage fallback changes back to genuine word timing at the next independently timed clip', async (t) => {
  let requests = 0;
  const sim = simulation(t, {
    render: true,
    response: (text, seconds) =>
      requests++ === 0 ? verifiedResponse(text, seconds) : wavResponse(text, seconds),
  });
  await sim.start(source(65));
  assert.equal(sim.player.state.timingGranularity, 'passage');
  assert.equal(sim.player.state.word, 0);
  await sim.advance(30.3);
  assert.equal(sim.player.state.timingGranularity, 'word');
  assert.ok(sim.player.state.word >= 60);
  assert.equal(sim.player.state.timing, 'Model word timing');
});
