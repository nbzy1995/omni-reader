/**
 * Actual installer API with small, independently hashed binary fixtures.
 * Cache Storage, HTTP, and the worker message boundary are simulated. These
 * tests do not execute a voice model or establish audible/browser performance.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { IDBFactory } from 'fake-indexeddb';

const A = 'kokoro-q8';
const B = 'kokoro-q8f16';
const C = 'kitten-pico-en';
const encoder = new TextEncoder();
let moduleSequence = 0;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, description) {
  const deadline = performance.now() + 2000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${description}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeFixture() {
  const files = new Map();
  const asset = (url, source) => {
    const bytes = source instanceof Uint8Array ? source : encoder.encode(source);
    files.set(url, bytes);
    return { url, bytes: bytes.byteLength, sha256: digest(bytes) };
  };
  const model = (id, start) => {
    const parts = [17, 23, 11].map((length, index) =>
      asset(
        `/models/test/${id}/part-${index}.bin`,
        Uint8Array.from({ length }, (_, i) => (start + index * 31 + i * 7) % 256),
      ),
    );
    const bytes = Uint8Array.from(parts.flatMap((part) => [...files.get(part.url)]));
    return { bytes: bytes.byteLength, sha256: digest(bytes), parts };
  };
  const manifest = {
    revision: 'installer-regression-fixture',
    sampleRate: 24000,
    models: {
      [A]: model(A, 3),
      [B]: model(B, 107),
      [C]: { ...model(C, 173), engine: 'kitten2', voiceIds: ['eleanor'] },
    },
    voices: {
      eleanor: asset(
        '/models/test/eleanor.bin',
        new Uint8Array(new Float32Array([0.3, -0.4, 0.5, 0.6]).buffer),
      ),
      af_heart: asset(
        '/models/test/af_heart.bin',
        new Uint8Array(new Float32Array([0.1, -0.2, 0.3, 0.4]).buffer),
      ),
      af_bella: asset(
        '/models/test/af_bella.bin',
        new Uint8Array(new Float32Array([0.2, 0.3, -0.5, 0.7]).buffer),
      ),
    },
    tokenizer: asset(
      '/models/test/tokenizer.json',
      JSON.stringify({ model: { vocab: { R: 1, e: 2, a: 3, d: 4, y: 5, '.': 6 } } }),
    ),
  };
  return {
    manifest,
    files,
    modelBytes(id) {
      return Uint8Array.from(manifest.models[id].parts.flatMap((part) => [...files.get(part.url)]));
    },
  };
}

function keyOf(request) {
  return new URL(typeof request === 'string' ? request : request.url, 'https://cadence.test').href;
}

class MemoryCache {
  constructor(owner, name) {
    this.owner = owner;
    this.name = name;
    this.entries = new Map();
  }
  async match(request) {
    return this.entries.get(keyOf(request))?.clone();
  }
  async put(request, response) {
    const key = keyOf(request);
    const body = new Uint8Array(await response.clone().arrayBuffer());
    this.owner.puts.push({ name: this.name, key, bytes: body.byteLength });
    if (this.owner.quota?.({ name: this.name, key, bytes: body.byteLength })) {
      throw new DOMException('Storage quota exceeded', 'QuotaExceededError');
    }
    this.entries.set(
      key,
      new Response(body, { status: response.status, headers: response.headers }),
    );
  }
  async delete(request) {
    return this.entries.delete(keyOf(request));
  }
}

class MemoryCacheStorage {
  stores = new Map();
  deleted = [];
  puts = [];
  quota;
  async open(name) {
    if (!this.stores.has(name)) this.stores.set(name, new MemoryCache(this, name));
    return this.stores.get(name);
  }
  async keys() {
    return [...this.stores.keys()];
  }
  async delete(name) {
    this.deleted.push(name);
    return this.stores.delete(name);
  }
  async snapshot() {
    const result = {};
    for (const [name, cache] of this.stores) {
      result[name] = {};
      for (const [key, response] of cache.entries) {
        result[name][key] = [...new Uint8Array(await response.clone().arrayBuffer())];
      }
    }
    return result;
  }
}

async function setup(t) {
  const fixture = makeFixture();
  const caches = new MemoryCacheStorage();
  const requests = [];
  const workers = [];
  const modules = [];
  const events = [];
  const descriptors = new Map();
  const books = new Map([
    ['user-epub', { title: 'Imported book', position: 812, bookmarks: [12, 97] }],
  ]);
  const untouchedBooks = structuredClone([...books]);
  const databaseCalls = [];
  const env = {
    fixture,
    caches,
    requests,
    workers,
    events,
    books,
    autoReady: true,
    manifestGate: null,
    badBodies: new Map(),
    manifestRequests: 0,
  };

  const patch = (name, value) => {
    descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
  };
  class FakeWorker {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.messages = [];
      this.terminated = false;
      workers.push(this);
    }
    postMessage(message, transfer = []) {
      assert.equal(this.terminated, false, 'a terminated worker cannot receive more messages');
      // Preserve the real transfer/detachment behavior, not merely object references.
      const copied = structuredClone(message, { transfer });
      this.messages.push(copied);
      if ((copied.type === 'load' && env.autoReady) || copied.type === 'voice') {
        queueMicrotask(() => {
          if (!this.terminated) this.reply(copied.id);
        });
      }
    }
    reply(id, result = { ok: true }) {
      this.onmessage?.({ data: { id, ...result } });
    }
    terminate() {
      this.terminated = true;
    }
  }
  patch('Worker', FakeWorker);
  patch('window', { isSecureContext: true, caches, location: { href: 'https://cadence.test/' } });
  patch('caches', caches);
  patch('navigator', {
    storage: { estimate: async () => ({ quota: 10_000_000_000, usage: 1024 }) },
  });
  const modelDatabase = new IDBFactory();
  patch('indexedDB', {
    open(...args) {
      databaseCalls.push(['open', ...args]);
      assert.equal(
        args[0],
        'cadence-model-assets-v1',
        'installer can access only its model-asset database',
      );
      return modelDatabase.open(...args);
    },
    deleteDatabase(...args) {
      databaseCalls.push(['deleteDatabase', ...args]);
      throw new Error('Installer must not delete a database.');
    },
  });
  patch('fetch', async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, 'https://cadence.test');
    requests.push({ path: url.pathname, signal: init.signal });
    init.signal?.throwIfAborted();
    if (url.pathname === '/models/kokoro/manifest.json') {
      env.manifestRequests++;
      if (env.manifestGate) await env.manifestGate.promise;
      return Response.json(fixture.manifest);
    }
    const body = env.badBodies.get(url.pathname) ?? fixture.files.get(url.pathname);
    if (!body) return new Response('Unknown test asset', { status: 404 });
    const bytes = body.slice();
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.byteLength; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          controller.close();
        },
      }),
      { headers: { 'Content-Type': 'application/octet-stream' } },
    );
  });
  const foreign = await caches.open('unrelated-application-cache');
  await foreign.put('/preserve-me', new Response('independent application data'));

  env.patch = patch;
  env.fresh = async (shared = false) => {
    const url = new URL(
      `../lib/reader/browser-voice.ts${shared ? '' : `?installer-test=${++moduleSequence}`}`,
      import.meta.url,
    );
    const api = await import(url.href);
    modules.push(api);
    api.subscribeBrowserVoice((state) => events.push({ ...state }));
    return api;
  };
  env.fetchCount = (path) => requests.filter((item) => item.path === path).length;
  env.assertBooksUntouched = async () => {
    assert.ok(
      databaseCalls.every((call) => call[0] === 'open' && call[1] === 'cadence-model-assets-v1'),
      'model operations never access the book database',
    );
    assert.deepEqual([...books], untouchedBooks);
    assert.equal(
      await (await (await caches.open('unrelated-application-cache')).match('/preserve-me')).text(),
      'independent application data',
    );
  };
  t.after(() => {
    for (const api of modules.reverse()) {
      api.cancelBrowserVoiceInstallation();
      api.unloadBrowserVoice();
    }
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return env;
}

await test('verified installation transfers exact model bytes, then unload/load reuses persistent assets', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(A);
  const first = env.workers[0];
  assert.equal(first.messages[0].prime, true, 'explicit Install primes before reporting Ready');
  assert.deepEqual(new Uint8Array(first.messages[0].model), env.fixture.modelBytes(A));
  assert.deepEqual(first.messages[0].vocab, { R: 1, e: 2, a: 3, d: 4, y: 5, '.': 6 });
  assert.equal(env.events.at(-1).status, 'ready');
  assert.equal(env.events.at(-1).persistent, true);
  const fetched = env.requests.length;
  api.unloadBrowserVoice();
  assert.equal(first.terminated, true);
  assert.equal((await api.inspectBrowserVoice(A)).status, 'installed');
  await api.loadBrowserVoice(A);
  assert.equal(env.workers.length, 2);
  assert.equal(env.workers[1].messages[0].prime, true, 'explicit Load retains the real warmup');
  assert.equal(env.requests.length, fetched, 'reload does not fetch already verified assets');
  assert.deepEqual(new Uint8Array(env.workers[1].messages[0].model), env.fixture.modelBytes(A));
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
  await env.assertBooksUntouched();
});

await test('same-length corruption fails SHA-256 verification before installation or worker creation', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  const part = env.fixture.manifest.models[A].parts[1];
  const corrupt = env.fixture.files.get(part.url).slice();
  corrupt[4] ^= 0xff;
  env.badBodies.set(part.url, corrupt);
  await assert.rejects(api.installBrowserVoice(A), /integrity check/);
  assert.equal(env.workers.length, 0);
  assert.equal(env.events.at(-1).status, 'error');
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  assert.equal(
    env.events.some((event) => event.status === 'ready'),
    false,
  );
});

await test('truncated download is rejected instead of accepting its advertised asset length', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  const part = env.fixture.manifest.models[A].parts[0];
  env.badBodies.set(part.url, env.fixture.files.get(part.url).slice(0, -1));
  await assert.rejects(api.installBrowserVoice(A), /interrupted|incomplete/);
  assert.equal(env.workers.length, 0);
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
});

await test('a corrupt cached part is revalidated and replaced before a later load', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(A);
  api.unloadBrowserVoice();
  const part = env.fixture.manifest.models[A].parts[0];
  const store = [...env.caches.stores.entries()].find(([name]) => name.endsWith(A))[1];
  const corrupt = env.fixture.files.get(part.url).slice();
  corrupt[0] ^= 0x80;
  await store.put(part.url, new Response(corrupt));
  const before = env.fetchCount(part.url);
  await api.loadBrowserVoice(A);
  assert.equal(env.fetchCount(part.url), before + 1);
  assert.deepEqual(new Uint8Array(env.workers.at(-1).messages[0].model), env.fixture.modelBytes(A));
  assert.equal((await api.inspectBrowserVoice(A)).status, 'ready');
});

await test('cancel before a delayed manifest resolves cannot delete a current model or override its replacement', async (t) => {
  const env = await setup(t);
  const original = await env.fresh();
  await original.installBrowserVoice(B);
  original.unloadBrowserVoice();
  const before = await env.caches.snapshot();
  const deletedBefore = env.caches.deleted.length;
  const fresh = await env.fresh();
  const gate = deferred();
  env.manifestGate = gate;
  const manifestsBefore = env.manifestRequests;
  const oldInstall = fresh.installBrowserVoice(A);
  const oldRejected = assert.rejects(oldInstall, { name: 'AbortError' });
  await waitFor(
    () => env.manifestRequests > manifestsBefore,
    'the old installer awaits its manifest',
  );
  fresh.cancelBrowserVoiceInstallation();
  const currentInstall = fresh.installBrowserVoice(B);
  gate.resolve();
  await Promise.all([oldRejected, currentInstall]);
  assert.equal(env.events.at(-1).model, B);
  assert.equal(env.events.at(-1).status, 'ready');
  assert.deepEqual(
    env.caches.deleted.slice(deletedBefore),
    [],
    'the canceled installer must not delete model B',
  );
  assert.deepEqual(await env.caches.snapshot(), before);
  assert.equal(
    env.requests.some((request) => request.path.includes(`/${A}/`)),
    false,
  );
  await env.assertBooksUntouched();
});

await test('quota failure in both persistent backends falls back to session-only readiness despite a large quota estimate', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  const firstPart = env.fixture.manifest.models[A].parts[0].url;
  env.caches.quota = ({ name, key }) =>
    name.startsWith('cadence-voice-') && key !== keyOf(firstPart);
  env.patch('indexedDB', {
    open() {
      throw new DOMException('No model storage', 'QuotaExceededError');
    },
  });
  await api.installBrowserVoice(A);
  assert.equal(env.events.at(-1).status, 'ready');
  assert.equal(
    env.events.at(-1).persistent,
    false,
    'a loaded worker must not imply a saved installation',
  );
  assert.ok(
    env.events.at(-1).storageAvailableBytes > 1_000_000_000,
    'reported quota alone cannot establish that cache.put will succeed',
  );
  assert.deepEqual(new Uint8Array(env.workers[0].messages[0].model), env.fixture.modelBytes(A));
  for (const part of env.fixture.manifest.models[A].parts)
    assert.equal(env.fetchCount(part.url), 1, 'mixed disk/memory parts are not downloaded twice');
  const modelStores = [...env.caches.stores.entries()].filter(([name]) =>
    name.startsWith('cadence-voice-'),
  );
  assert.ok(
    modelStores.every(([, store]) => store.entries.size === 0),
    'partial persistent weights are removed after the session-only load',
  );
  api.unloadBrowserVoice();
  assert.equal(env.workers[0].terminated, true);
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  await assert.rejects(api.loadBrowserVoice(A), /Install the selected model first/);
  await env.assertBooksUntouched();
});

await test('installing another model terminates the old worker and replaces only model-owned storage', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(A);
  const oldWorker = env.workers[0];
  await api.installBrowserVoice(B);
  assert.equal(oldWorker.terminated, true);
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
  assert.deepEqual(new Uint8Array(env.workers.at(-1).messages[0].model), env.fixture.modelBytes(B));
  const storedModels = (await env.caches.keys()).filter((name) =>
    name.startsWith('cadence-voice-'),
  );
  assert.equal(storedModels.length, 1);
  assert.ok(storedModels[0].endsWith(B));
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  await env.assertBooksUntouched();
});

await test('unsupported and uninstalled models fail load without downloads or worker creation', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await assert.rejects(api.loadBrowserVoice('not-a-model'), /supported local model/);
  await assert.rejects(api.loadBrowserVoice(A), /Install the selected model first/);
  assert.equal(env.workers.length, 0);
  assert.deepEqual(
    env.requests.map((request) => request.path),
    ['/models/kokoro/manifest.json'],
  );
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
});

await test('cancel during worker load rejects the pending install and ignores late ready messages', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  env.autoReady = false;
  const installing = api.installBrowserVoice(A);
  const rejected = assert.rejects(installing, { name: 'AbortError' });
  await waitFor(
    () => env.workers[0]?.messages.some((message) => message.type === 'load'),
    'worker receives model initialization',
  );
  assert.equal(env.events.at(-1).status, 'loading');
  assert.equal(
    env.events.some((event) => event.status === 'ready'),
    false,
    'download completion is not worker readiness',
  );
  const stale = env.workers[0],
    loadId = stale.messages[0].id;
  api.cancelBrowserVoiceInstallation();
  assert.equal(stale.terminated, true);
  const eventsAfterCancel = env.events.length;
  stale.reply(loadId);
  await rejected;
  assert.equal(
    env.events.slice(eventsAfterCancel).some((event) => event.status === 'ready'),
    false,
  );
  assert.equal(
    (await api.inspectBrowserVoice(A)).status,
    'installed',
    'verified persistent files survive a canceled kernel load',
  );
  env.autoReady = true;
  await api.loadBrowserVoice(A);
  assert.equal(env.events.at(-1).status, 'ready');
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
});

await test('Remove after readiness terminates the worker and leaves books and other caches intact', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(A);
  const current = env.workers[0];
  await api.removeBrowserVoice(A);
  assert.equal(current.terminated, true);
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  assert.equal(env.events.at(-1).status, 'not-installed');
  await env.assertBooksUntouched();
});

await test('fixed Kokoro model idle unload terminates its runtime while retaining selection and verified cache', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await api.installBrowserVoice(A);
  const first = env.workers[0];
  const cacheBefore = await env.caches.snapshot();
  const fetchesBefore = env.requests.length;
  t.mock.timers.tick(119999);
  assert.equal(
    first.terminated,
    false,
    'the warm runtime remains available before its idle threshold',
  );
  t.mock.timers.tick(1);
  assert.equal(
    first.terminated,
    true,
    'idle unload actually terminates the worker owning the WASM heap',
  );
  assert.equal(env.events.at(-1).model, A, 'unloading must not change the selected speech model');
  assert.equal(
    env.events.at(-1).status,
    'installed',
    'weights remain installed after releasing runtime RAM',
  );
  assert.equal((await api.inspectBrowserVoice(A)).status, 'installed');
  assert.deepEqual(
    await env.caches.snapshot(),
    cacheBefore,
    'no verified model cache is deleted by idle unload',
  );
  await api.loadBrowserVoice(A);
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
  assert.equal(env.workers.at(-1).messages[0].voiceId, 'af_heart');
  assert.deepEqual(new Uint8Array(env.workers.at(-1).messages[0].model), env.fixture.modelBytes(A));
  assert.equal(
    env.requests.length,
    fetchesBefore,
    'the same model reloads from its verified local cache',
  );
  await env.assertBooksUntouched();
});

await test('fixed Kokoro active inference prevents idle termination and completion rearms the idle deadline', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await api.installBrowserVoice(A);
  const worker = env.workers[0];
  t.mock.timers.tick(119000);
  const audio = api.synthesizeBrowserVoice('Hello.', { model: A, voice: 'af_heart' });
  await waitFor(
    () => worker.messages.some((message) => message.type === 'generate'),
    'a real public API generation reaches the worker boundary',
  );
  const request = worker.messages.find((message) => message.type === 'generate');
  t.mock.timers.tick(600000);
  assert.equal(
    worker.terminated,
    false,
    'a pending inference must not lose its runtime to the idle timer',
  );
  worker.reply(request.id, {
    ok: true,
    pcm: Float32Array.of(0, 0.1, -0.1, 0),
    sampleRate: 24000,
    duration: 4 / 24000,
    timings: [{ charStart: 0, charEnd: 6, start: 0, end: 4 / 24000 }],
  });
  assert.equal((await audio).model, A, 'generation keeps the chosen Kokoro model');
  t.mock.timers.tick(119999);
  assert.equal(worker.terminated, false, 'the inactivity window begins after inference completion');
  t.mock.timers.tick(1);
  assert.equal(worker.terminated, true);
  assert.equal(env.events.at(-1).model, A);
  assert.equal(env.events.at(-1).status, 'installed');
  await env.assertBooksUntouched();
});

await test('cancelled narration sends its request ID to the same Kokoro worker and the next request remains usable', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(A);
  const worker = env.workers[0];
  const fetches = env.requests.length;
  const cacheBefore = await env.caches.snapshot();
  const controller = new AbortController();
  const pending = api.synthesizeBrowserVoice(
    'First passage.',
    { model: A, voice: 'af_heart' },
    controller.signal,
  );
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await waitFor(
    () => worker.messages.some((message) => message.type === 'generate'),
    'first generation is submitted',
  );
  const first = worker.messages.find((message) => message.type === 'generate');
  controller.abort();
  await rejected;
  assert.ok(
    worker.messages.some((message) => message.type === 'cancel' && message.requestId === first.id),
    'cancellation reaches the worker queue, not just the UI promise',
  );
  assert.equal(
    worker.terminated,
    false,
    'cancel does not silently swap or unload the chosen model',
  );
  assert.equal(env.events.at(-1).model, A);
  const next = api.synthesizeBrowserVoice('Next passage.', { model: A, voice: 'af_heart' });
  await waitFor(
    () => worker.messages.filter((message) => message.type === 'generate').length === 2,
    'next generation reuses the same worker',
  );
  const second = worker.messages.filter((message) => message.type === 'generate')[1];
  const payload = {
    ok: true,
    pcm: Float32Array.of(0, 0.1, -0.1, 0),
    sampleRate: 24000,
    duration: 4 / 24000,
    timings: [{ charStart: 0, charEnd: 13, start: 0, end: 4 / 24000 }],
  };
  worker.reply(first.id, payload); // A late result from the interrupted passage.
  worker.reply(second.id, payload);
  assert.equal((await next).model, A);
  assert.equal(env.workers.length, 1);
  assert.equal(
    env.requests.length,
    fetches,
    'interrupt/replay does not refetch or reload model weights',
  );
  assert.deepEqual(await env.caches.snapshot(), cacheBefore);
  await env.assertBooksUntouched();
});

for (const [model, voice, engine] of [
  [A, 'af_heart', 'kokoro'],
  [C, 'eleanor', 'kitten2'],
]) {
  await test(`cached ${model} Play loads without a discarded warmup and keeps the requested source and voice`, async (t) => {
    const env = await setup(t);
    const installed = await env.fresh();
    await installed.installBrowserVoice(model, voice);
    assert.equal(env.workers[0].messages[0].prime, true, 'explicit Install still primes');
    installed.unloadBrowserVoice();
    const fresh = await env.fresh(); // Reloaded page: persistent weights, no runtime.
    assert.equal((await fresh.inspectBrowserVoice(model)).status, 'installed');
    const requestsBefore = env.requests.length;
    const source = 'Alice was beginning to get very tired of sitting by her sister.';
    const narration = fresh.synthesizeBrowserVoice(source, { model, voice });
    await waitFor(
      () => env.workers.at(-1)?.messages.some((message) => message.type === 'generate'),
      'first requested source reaches the new worker',
    );
    const worker = env.workers.at(-1);
    const [load, generate] = worker.messages;
    assert.deepEqual(
      worker.messages.map((message) => message.type),
      ['load', 'generate'],
    );
    assert.equal(load.prime, false, 'critical Play path requests no throwaway Ready inference');
    assert.equal(load.engine, engine);
    assert.equal(load.voiceId, voice);
    assert.deepEqual(
      new Uint8Array(load.model),
      env.fixture.modelBytes(model),
      'no smaller-model fallback or changed weights',
    );
    assert.equal(
      generate.text,
      source,
      'the first generated passage is the exact requested source',
    );
    assert.equal(
      env.requests.length,
      requestsBefore,
      'cached Play does not refetch model or voice assets',
    );
    worker.reply(generate.id, {
      ok: true,
      pcm: Float32Array.of(0, 0.1, -0.1, 0),
      sampleRate: 24000,
      duration: 4 / 24000,
      timings: [{ charStart: 0, charEnd: source.length, start: 0, end: 4 / 24000 }],
    });
    assert.equal((await narration).model, model);
    assert.equal(env.events.at(-1).model, model);
    assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
    fresh.unloadBrowserVoice();
    await fresh.loadBrowserVoice(model, voice);
    assert.equal(
      env.workers.at(-1).messages[0].prime,
      true,
      'a subsequent explicit Load still primes the same model',
    );
    assert.equal(env.workers.at(-1).messages[0].voiceId, voice);
    await env.assertBooksUntouched();
  });
}

await test('Play during explicit loading shares its primed worker instead of replacing or duplicating initialization', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  await api.installBrowserVoice(C, 'eleanor');
  api.unloadBrowserVoice();
  env.autoReady = false;
  const loading = api.loadBrowserVoice(C, 'eleanor');
  await waitFor(
    () =>
      env.workers.length === 2 &&
      !env.workers.at(-1).terminated &&
      env.workers.at(-1).messages.some((message) => message.type === 'load'),
    'explicit load reaches the new worker',
  );
  const worker = env.workers.at(-1),
    load = worker.messages[0];
  assert.equal(load.prime, true);
  const narration = api.synthesizeBrowserVoice('This is the selected source.', {
    model: C,
    voice: 'eleanor',
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    worker.messages.map((message) => message.type),
    ['load'],
    'Play waits for the in-flight load',
  );
  worker.reply(load.id);
  await loading;
  await waitFor(
    () => worker.messages.some((message) => message.type === 'generate'),
    'requested source follows the shared ready signal',
  );
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
  assert.equal(worker.messages.filter((message) => message.type === 'load').length, 1);
  const generate = worker.messages.find((message) => message.type === 'generate');
  assert.equal(generate.text, 'This is the selected source.');
  worker.reply(generate.id, {
    ok: true,
    pcm: Float32Array.of(0, 0.1, -0.1, 0),
    sampleRate: 24000,
    duration: 4 / 24000,
    timings: [{ charStart: 0, charEnd: generate.text.length, start: 0, end: 4 / 24000 }],
  });
  assert.equal((await narration).model, C);
});

await test('readiness is synchronous and specific to the loaded model and voice through load/unload', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  assert.equal(api.isBrowserVoiceReady(A, 'af_heart'), false);
  assert.equal(
    env.requests.length,
    0,
    'checking readiness performs no network or storage initialization',
  );
  await api.installBrowserVoice(A, 'af_heart');
  const requests = env.requests.length;
  assert.equal(api.isBrowserVoiceReady(A, 'af_heart'), true);
  assert.equal(
    api.isBrowserVoiceReady(B, 'af_heart'),
    false,
    'another model does not inherit readiness',
  );
  assert.equal(
    api.isBrowserVoiceReady(A, 'af_bella'),
    false,
    'another voice does not inherit readiness',
  );
  assert.equal(env.requests.length, requests);
  api.unloadBrowserVoice();
  assert.equal(
    api.isBrowserVoiceReady(A, 'af_heart'),
    false,
    'installed weights are not a loaded runtime',
  );
  env.autoReady = false;
  const loading = api.loadBrowserVoice(A, 'af_heart');
  await waitFor(
    () =>
      env.workers.length === 2 &&
      env.workers.at(-1).messages.some((message) => message.type === 'load'),
    'fresh initialization is pending',
  );
  assert.equal(api.isBrowserVoiceReady(A, 'af_heart'), false, 'a pending load is not Ready');
  const worker = env.workers.at(-1);
  worker.reply(worker.messages[0].id);
  await loading;
  assert.equal(api.isBrowserVoiceReady(A, 'af_heart'), true);
  await api.loadBrowserVoice(A, 'af_bella');
  assert.equal(api.isBrowserVoiceReady(A, 'af_heart'), false);
  assert.equal(api.isBrowserVoiceReady(A, 'af_bella'), true);
});

await test('prepared audio identity follows exact assets/runtime without installing or switching a model', async (t) => {
  const env = await setup(t);
  let api = await env.fresh();
  const identity = await api.getBrowserVoiceIdentity({ model: A, voice: 'af_heart' });
  assert.equal(await api.getBrowserVoiceIdentity({ model: A, voice: 'af_heart' }), identity);
  assert.notEqual(await api.getBrowserVoiceIdentity({ model: B, voice: 'af_heart' }), identity);
  assert.notEqual(await api.getBrowserVoiceIdentity({ model: A, voice: 'af_bella' }), identity);
  assert.equal(env.workers.length, 0, 'identity lookup does not instantiate a runtime');
  assert.ok(
    env.requests.every((request) => request.path === '/models/kokoro/manifest.json'),
    'identity lookup does not fetch weights or voices',
  );
  const original = structuredClone(env.fixture.manifest);
  for (const mutate of [
    (manifest) => {
      manifest.models[A].sha256 = 'b'.repeat(64);
    },
    (manifest) => {
      manifest.voices.af_heart.sha256 = 'c'.repeat(64);
    },
    (manifest) => {
      manifest.tokenizer.sha256 = 'd'.repeat(64);
    },
    (manifest) => {
      manifest.runtime = { url: '/voice-runtime/worker.js', sha256: 'e'.repeat(64) };
    },
    (manifest) => {
      manifest.revision = 'new-pinned-revision';
    },
  ]) {
    env.fixture.manifest = structuredClone(original);
    mutate(env.fixture.manifest);
    api = await env.fresh();
    assert.notEqual(await api.getBrowserVoiceIdentity({ model: A, voice: 'af_heart' }), identity);
    assert.equal(env.workers.length, 0);
  }
  await env.assertBooksUntouched();
});

await test('browser Play starts with the exact selected source phrase using the chosen cold or ready model', async (t) => {
  const env = await setup(t);
  const api = await env.fresh(true);
  const { IDBFactory } = await import('fake-indexeddb');
  env.patch('indexedDB', new IDBFactory());
  const { ReaderPlayback } = await import('../lib/reader/playback.ts');
  const { indexDocument } = await import('../lib/reader/documents.ts');
  const contexts = [];
  class InitialAudioContext {
    constructor() {
      this.currentTime = 0;
      this.sampleRate = 48000;
      this.state = 'suspended';
      this.destination = {};
      this.started = [];
      contexts.push(this);
    }
    createGain() {
      return { gain: { value: 1 }, connect() {}, disconnect() {} };
    }
    createBufferSource() {
      throw new Error('A pending first speech response must not schedule audio.');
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
  env.patch('AudioContext', InitialAudioContext);
  env.patch('requestAnimationFrame', () => 1);
  env.patch('cancelAnimationFrame', () => {});
  const sourceWords = Array.from({ length: 32 }, (_, i) => `source${i}`);
  let bookId = 0;
  async function firstPassage(model, voice) {
    const document = {
      id: `prepared-browser-${++bookId}`,
      title: 'Exact source',
      author: '',
      format: 'text',
      importedAt: 0,
      warnings: [],
      sections: [
        {
          id: 's',
          title: 'Chapter',
          blocks: [{ id: 'b', kind: 'paragraph', text: sourceWords.join('  ') }],
        },
      ],
    };
    const states = [],
      player = new ReaderPlayback(
        () => {},
        (state) => states.push({ ...state }),
      );
    player.load(document, indexDocument(document));
    player.configure({ mode: 'browser', model, voice });
    const before = env.workers.reduce(
      (n, worker) => n + worker.messages.filter((message) => message.type === 'generate').length,
      0,
    );
    const playing = player.play(2);
    try {
      await waitFor(
        () =>
          env.workers.reduce(
            (n, worker) =>
              n + worker.messages.filter((message) => message.type === 'generate').length,
            0,
          ) > before,
        'the selected first phrase starts generating',
      );
      const worker = env.workers.at(-1),
        request = worker.messages.filter((message) => message.type === 'generate').at(-1);
      assert.equal(
        request.text,
        sourceWords.slice(2, 18).join('  ') + '  ',
        'the short first request starts at word2 and preserves exact source spacing through word17',
      );
      assert.equal(player.state.word, 2);
      assert.equal(player.state.status, 'loading');
      assert.equal(player.state.timing, 'Buffering…');
      assert.equal(
        player.state.synthesisRequests,
        1,
        'direct Play invokes the selected model once for the first source phrase',
      );
      assert.equal(player.settings.model, model);
      assert.equal(player.settings.voice, voice);
      assert.equal(player.settings.rate, 1);
      assert.equal(contexts.at(-1).state, 'suspended');
      assert.equal(contexts.at(-1).started.length, 0);
      assert.equal(player.index.words.length, 32);
      assert.equal(
        player.canPlayPrepared(2),
        false,
        'a pending first phrase cannot claim the whole unit Ready',
      );
      assert.equal(
        states.at(-1).status,
        'idle',
        'direct Play does not start a separate full-unit preparation job',
      );
      assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
      assert.deepEqual(new Uint8Array(worker.messages[0].model), env.fixture.modelBytes(model));
    } finally {
      player.pause();
      await playing;
      player.dispose();
    }
  }
  for (const [model, voice] of [
    [A, 'af_heart'],
    [C, 'eleanor'],
  ]) {
    await api.installBrowserVoice(model, voice);
    await firstPassage(model, voice);
    api.unloadBrowserVoice();
    await firstPassage(model, voice);
    assert.equal(
      env.workers.at(-1).messages[0].prime,
      false,
      'cold progressive playback begins with source, without a discarded extra warmup',
    );
  }
  await env.assertBooksUntouched();
});

async function modelAssetRecords(mutate) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('cadence-model-assets-v1', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('assets', mutate ? 'readwrite' : 'readonly'),
        store = tx.objectStore('assets');
      let records;
      const request = store.getAll();
      request.onsuccess = () => {
        records = request.result;
        if (mutate) mutate(records, store);
      };
      tx.oncomplete = () => resolve(records);
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

await test('CacheStorage quota falls back to persistent exact IndexedDB assets across unload and page reload', async (t) => {
  const env = await setup(t);
  let api = await env.fresh();
  env.caches.quota = ({ name }) => name.startsWith('cadence-voice-');
  await api.installBrowserVoice(A);
  assert.equal(env.events.at(-1).status, 'ready');
  assert.equal(env.events.at(-1).persistent, true);
  const stored = await modelAssetRecords();
  assert.equal(
    stored.filter((record) => record.namespace.endsWith(A)).length,
    6,
    'three shards, tokenizer, selected voice and completion marker commit',
  );
  assert.ok(stored.every((record) => record.body instanceof Blob));
  const downloads = env.requests.filter((request) =>
    request.path.startsWith('/models/test/'),
  ).length;
  api.unloadBrowserVoice();
  api = await env.fresh();
  assert.equal((await api.inspectBrowserVoice(A)).status, 'installed');
  await api.loadBrowserVoice(A);
  assert.equal(env.events.at(-1).persistent, true);
  assert.equal(
    env.requests.filter((request) => request.path.startsWith('/models/test/')).length,
    downloads,
    'reload reads all selected assets from disk',
  );
  assert.deepEqual(new Uint8Array(env.workers.at(-1).messages[0].model), env.fixture.modelBytes(A));
  assert.equal(env.workers.filter((worker) => !worker.terminated).length, 1);
  await env.assertBooksUntouched();
});

await test('a corrupt IndexedDB shard is SHA256 checked and replaced before worker load', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  env.caches.quota = ({ name }) => name.startsWith('cadence-voice-');
  await api.installBrowserVoice(A);
  api.unloadBrowserVoice();
  const part = env.fixture.manifest.models[A].parts[1],
    corrupt = env.fixture.files.get(part.url).slice();
  corrupt[0] ^= 128;
  await modelAssetRecords((records, store) => {
    const record = records.find((record) => JSON.parse(record.key)[1] === part.url);
    store.put({ ...record, body: new Blob([corrupt]) });
  });
  const count = env.fetchCount(part.url);
  await api.loadBrowserVoice(A);
  assert.equal(env.fetchCount(part.url), count + 1);
  assert.deepEqual(new Uint8Array(env.workers.at(-1).messages[0].model), env.fixture.modelBytes(A));
});

await test('replacement and Remove prune IndexedDB model assets without touching books or foreign caches', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  env.caches.quota = ({ name }) => name.startsWith('cadence-voice-');
  await api.installBrowserVoice(A);
  await api.installBrowserVoice(B);
  const records = await modelAssetRecords();
  assert.ok(records.length > 0);
  assert.ok(records.every((record) => record.namespace.endsWith(B)));
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  await api.removeBrowserVoice(B);
  assert.deepEqual(await modelAssetRecords(), []);
  assert.equal((await api.inspectBrowserVoice(B)).status, 'not-installed');
  await env.assertBooksUntouched();
});

await test('delayed fallback writes cannot resurrect a replaced or removed model namespace', async (t) => {
  const env = await setup(t);
  env.caches.quota = ({ name }) => name.startsWith('cadence-voice-');
  const { openModelAssetCache, retainModelAssetFallback, removeModelAssetFallback } =
    await import('../lib/reader/model-asset-cache.ts');
  const first = 'cadence-voice-v1-fixture-first',
    second = 'cadence-voice-v1-fixture-second';
  await retainModelAssetFallback(first);
  const cache = await openModelAssetCache(first),
    response = new Response('verified fixture'),
    gate = deferred();
  const blob = response.blob.bind(response);
  response.blob = async () => {
    await gate.promise;
    return blob();
  };
  const writing = cache.put('/asset', response);
  const rejected = assert.rejects(writing, { name: 'AbortError' });
  await retainModelAssetFallback(second);
  gate.resolve();
  await rejected;
  assert.equal(
    (await modelAssetRecords()).some((record) => record.namespace === first),
    false,
  );
  const next = await openModelAssetCache(second);
  await next.put('/asset', new Response('selected'));
  await removeModelAssetFallback(second);
  await assert.rejects(next.put('/late', new Response('stale')), { name: 'AbortError' });
  assert.deepEqual(await modelAssetRecords(), []);
});

await test('an IndexedDB transaction aborted after write success cannot claim persistent installation', async (t) => {
  const env = await setup(t);
  const api = await env.fresh();
  env.caches.quota = ({ name }) => name.startsWith('cadence-voice-');
  const { IDBObjectStore } = await import('fake-indexeddb');
  const original = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    const request = original.apply(this, args);
    if (this.name === 'assets')
      request.addEventListener('success', () => this.transaction.abort(), { once: true });
    return request;
  };
  try {
    await assert.rejects(api.installBrowserVoice(A), /did not commit/);
  } finally {
    IDBObjectStore.prototype.put = original;
  }
  assert.equal(env.events.at(-1).status, 'error');
  assert.equal(
    env.events.some((event) => event.status === 'ready'),
    false,
  );
  assert.equal((await api.inspectBrowserVoice(A)).status, 'not-installed');
  assert.equal(env.workers.length, 0);
  assert.deepEqual(await modelAssetRecords(), []);
});
