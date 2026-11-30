import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderConnection } from '../lib/reader/provider-connection.ts';

const config = { endpoint: 'http://127.0.0.1:8765', model: 'kokoro', voice: 'af_heart' };
const health = () => Response.json({ ok: true, service: 'Cadence' });
const ready = (voice) =>
  Response.json({ ok: true, ready: true, model: 'kokoro', voice, primed: true, warmupSeconds: 0 });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const turn = () => new Promise((resolve) => setImmediate(resolve));
function fetchMock(t, fn) {
  const previous = globalThis.fetch;
  globalThis.fetch = fn;
  t.after(() => {
    globalThis.fetch = previous;
  });
}

test('Changing selection during health cannot warm or mark the old model Ready', async (t) => {
  const connection = new ProviderConnection(),
    request = deferred(),
    states = [],
    calls = [];
  fetchMock(t, (url, options) => {
    calls.push({ url, options });
    return request.promise;
  });
  const pending = connection.connect(config, (state) => states.push(state));
  connection.cancel(); // selectModel, voice/endpoint change, and unmount all use this.
  assert.equal(calls[0].options.signal.aborted, true);
  request.resolve(health()); // Deliberately emulate a transport ignoring abort.
  await pending;
  assert.equal(calls.length, 1);
  assert.deepEqual(states, [{ connected: false, text: 'Connecting…' }]);
});

test('Late warmup completion cannot overwrite a new voice or finish its connection', async (t) => {
  const connection = new ProviderConnection(),
    oldWarmup = deferred(),
    newWarmup = deferred(),
    states = [],
    calls = [];
  fetchMock(t, (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/health')) return Promise.resolve(health());
    return JSON.parse(options.body).voice === 'af_heart' ? oldWarmup.promise : newWarmup.promise;
  });
  const first = connection.connect(config, (state) => states.push({ request: 'old', ...state }));
  await turn();
  const second = connection.connect({ ...config, voice: 'am_adam' }, (state) =>
    states.push({ request: 'new', ...state }),
  );
  await turn();
  assert.equal(calls[1].options.signal.aborted, true);
  oldWarmup.resolve(ready('af_heart'));
  await first;
  assert.ok(!states.some((state) => state.connected));
  newWarmup.resolve(ready('am_adam'));
  await second;
  assert.deepEqual(
    states.filter((state) => state.connected),
    [{ request: 'new', connected: true, text: 'Ready' }],
  );
  assert.deepEqual(
    calls
      .filter((call) => call.url.endsWith('/v1/warmup'))
      .map((call) => JSON.parse(call.options.body).voice),
    ['af_heart', 'am_adam'],
  );
});

test('A stale connection failure cannot replace the current Ready message', async (t) => {
  const connection = new ProviderConnection(),
    oldHealth = deferred(),
    states = [];
  let calls = 0;
  fetchMock(t, (url, options) => {
    if (++calls === 1) return oldHealth.promise;
    return Promise.resolve(
      url.endsWith('/health') ? health() : ready(JSON.parse(options.body).voice),
    );
  });
  const first = connection.connect(config, (state) => states.push({ request: 'old', ...state }));
  await connection.connect({ ...config, endpoint: 'http://127.0.0.1:9000' }, (state) =>
    states.push({ request: 'new', ...state }),
  );
  oldHealth.reject(new Error('Old server failed.'));
  await first;
  assert.deepEqual(states.at(-1), { request: 'new', connected: true, text: 'Ready' });
  assert.ok(!states.some((state) => state.text === 'Old server failed.'));
});
