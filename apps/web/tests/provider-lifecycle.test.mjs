import test from 'node:test';
import assert from 'node:assert/strict';
let serial = 0;
const settings = { endpoint: '/api/voice', model: 'kokoro', voice: 'af_heart' };
const ready = () =>
  Response.json({
    ok: true,
    ready: true,
    model: 'kokoro',
    voice: 'af_heart',
    primed: true,
    warmupSeconds: 1,
  });
const speech = (text) =>
  Response.json({
    sourceText: text,
    audioBase64: 'AAAAAA==',
    duration: 1,
    timings: [{ charStart: 0, charEnd: text.length, start: 0, end: 1 }],
    timing: 'model',
    model: 'kokoro',
  });
const busy = () =>
  Response.json(
    { code: 'VOICE_BUSY', detail: 'Finishing another passage.' },
    { status: 429, headers: { 'Retry-After': '.25' } },
  );
const turn = () => new Promise((resolve) => setImmediate(resolve));
async function setup(t, fetch) {
  const original = globalThis.fetch;
  globalThis.fetch = fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  return import(`../lib/reader/provider.ts?review=${++serial}`);
}

test('aborted same-key warmup is replaced instead of reusing its rejected promise', async (t) => {
  const requests = [];
  const api = await setup(
    t,
    (_url, init) =>
      new Promise((resolve, reject) => {
        requests.push({ resolve, reject, init });
        init.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      }),
  );
  const firstController = new AbortController(),
    nextController = new AbortController();
  const first = api.prepareHostedVoice(settings, firstController.signal);
  const rejected = assert.rejects(first, { name: 'AbortError' });
  firstController.abort();
  const next = api.prepareHostedVoice(settings, nextController.signal);
  assert.equal(requests.length, 2);
  requests[1].resolve(ready());
  assert.equal((await next).ready, true);
  await rejected;
  assert.equal(nextController.signal.aborted, false);
});

test('Play waiting for warmup cancels immediately without canceling the shared model preparation', async (t) => {
  let finish;
  let requests = 0;
  const api = await setup(t, () => {
    requests++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const warming = api.prepareHostedVoice(settings);
  const controller = new AbortController();
  const playing = api.synthesize('Hello.', settings, controller.signal);
  const rejected = assert.rejects(playing, { name: 'AbortError' });
  controller.abort();
  await rejected;
  assert.equal(requests, 1, 'canceled Play never submits narration');
  finish(ready());
  assert.equal((await warming).ready, true);
});

test('native busy retry preserves exact selected model, voice and source', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const api = await setup(t, async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body });
    return requests.length < 3 ? busy() : speech(body.text);
  });
  const promise = api.synthesize('Exact source.', settings);
  await turn();
  t.mock.timers.tick(250);
  await turn();
  t.mock.timers.tick(250);
  await turn();
  assert.equal((await promise).model, 'kokoro');
  assert.equal(requests.length, 3);
  for (const request of requests)
    assert.deepEqual(request, {
      url: '/api/voice/v1/narrate',
      body: { text: 'Exact source.', model: 'kokoro', voice: 'af_heart', instruction: '' },
    });
});

test('account quota/rate-limit errors and other providers are never retried as native busy', async (t) => {
  let calls = 0;
  const api = await setup(t, async () => {
    calls++;
    return Response.json({ code: 'VOICE_PROVIDER_LIMIT', detail: 'Quota limit.' }, { status: 429 });
  });
  await assert.rejects(api.synthesize('Hello.', settings), /Quota limit/);
  assert.equal(calls, 1);
});

test('abort during native busy backoff removes its timer and submits no stale request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const api = await setup(t, async () => {
    calls++;
    return busy();
  });
  const controller = new AbortController();
  const pending = api.synthesize('Old location.', settings, controller.signal);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await turn();
  controller.abort();
  await rejected;
  t.mock.timers.tick(30000);
  await turn();
  assert.equal(calls, 1);
});

test('native busy retries have a finite attempt bound', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const api = await setup(t, async () => {
    calls++;
    return busy();
  });
  const result = assert.rejects(api.synthesize('Hello.', settings), /Finishing another passage/);
  for (let i = 0; i < 20; i++) {
    await turn();
    t.mock.timers.tick(2000);
  }
  await result;
  assert.equal(calls, 16);
});

test('voice warmup also waits for a finishing native graph before confirming readiness', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const api = await setup(t, async () => (++calls === 1 ? busy() : ready()));
  const result = api.prepareHostedVoice(settings);
  await turn();
  t.mock.timers.tick(250);
  await turn();
  assert.equal((await result).ready, true);
  assert.equal(calls, 2);
});
