import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../handler.mjs';
import { pcmToWav, validateSpeechInput } from '../engine.mjs';

const token = 'test-only-token-with-at-least-32-characters';
const env = { CADENCE_TTS_TOKEN: token, CADENCE_ALLOWED_ORIGINS: 'https://reader.example' };
const input = { text: 'Alice was beginning.', model: 'kokoro', voice: 'af_heart' };
const silentLogger = { error() {} };
const fake = () => ({
  state: () => ({ loaded: false }),
  generate: async (value) => ({
    sourceText: value.text,
    audioBase64: 'AA==',
    mimeType: 'audio/wav',
    duration: 1,
    timings: [],
    timing: 'none',
    model: 'kokoro',
  }),
  warmup: async (voice) => ({
    ok: true,
    ready: true,
    voice,
    model: 'kokoro',
    primed: true,
    warmupSeconds: 0.1,
  }),
});
const handler = (engine = fake(), overrides = {}) =>
  createHandler({ engine, environment: env, logger: silentLogger, ...overrides });
function request(path = '/v1/narrate', body = input, options = {}) {
  return new Request(`https://voice.example${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...options.headers,
    },
    body: JSON.stringify(body),
    ...options,
  });
}

test('unconfigured health and synthesis fail honestly without loading a model', async () => {
  const engine = fake();
  engine.generate = () => {
    throw new Error('must not load');
  };
  const serve = handler(engine, { environment: {} });
  const health = await serve(new Request('https://voice.example/health'));
  assert.equal(health.status, 503);
  assert.equal((await health.json()).ok, false);
  assert.equal((await serve(request())).status, 503);
});

test('wrong or missing bearer tokens reject before inference', async () => {
  const engine = fake();
  engine.generate = () => {
    throw new Error('must not load');
  };
  for (const authorization of ['', 'Bearer wrong', `bearer ${token}`]) {
    const response = await handler(engine)(
      request('/v1/narrate', input, {
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
      }),
    );
    assert.equal(response.status, 401);
  }
});

test('server-to-server calls need no Origin but preserve exact Unicode source', async () => {
  const text = '“Alice’s” book — 🐇 𝟙.\nNext line.';
  const response = await handler()(request('/v1/narrate', { ...input, text }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).sourceText, text);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('explicit allowed Origin succeeds, hostile/null Origin rejects', async () => {
  for (const origin of ['https://evil.example', 'null', 'https://reader.example/path']) {
    const response = await handler()(
      request('/v1/narrate', input, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          Origin: origin,
        },
      }),
    );
    assert.equal(response.status, 403);
  }
  const response = await handler()(
    request('/v1/narrate', input, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Origin: 'https://reader.example',
      },
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://reader.example');
});

test('CORS preflight is bounded to known routes and methods', async () => {
  const serve = handler();
  const response = await serve(
    new Request('https://voice.example/v1/narrate', {
      method: 'OPTIONS',
      headers: { Origin: 'https://reader.example' },
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
  assert.equal(
    (await serve(new Request('https://voice.example/arbitrary', { method: 'OPTIONS' }))).status,
    404,
  );
});

test('invalid JSON and non-JSON input fail before inference', async () => {
  const serve = handler();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal(
    (
      await serve(
        new Request('https://voice.example/v1/narrate', { method: 'POST', headers, body: '{' }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await serve(
        request('/v1/narrate', input, {
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
        }),
      )
    ).status,
    415,
  );
});

test('actual body byte limit applies even without Content-Length', async () => {
  const serve = handler();
  const response = await serve(request('/v1/narrate', { ...input, text: 'a'.repeat(17_000) }));
  assert.equal(response.status, 413);
  assert.equal((await response.json()).code, 'REQUEST_LIMIT');
});

test('model, voice, instruction, text and Unicode validation do not silently substitute', async () => {
  const serve = handler();
  for (const change of [
    { model: 'qwen' },
    { voice: '../secret' },
    { voice: '__proto__' },
    { instruction: 'Read differently' },
    { text: '' },
    { text: '\u0000' },
    { text: '\ud800' },
  ]) {
    assert.equal((await serve(request('/v1/narrate', { ...input, ...change }))).status, 400);
  }
  assert.equal(
    (await serve(request('/v1/narrate', { ...input, text: 'a'.repeat(1_201) }))).status,
    413,
  );
  assert.equal(validateSpeechInput({ ...input, text: '  Alice  ' }).text, '  Alice  ');
});

test('one active request rejects another while health remains available', async () => {
  let finish;
  const engine = fake();
  engine.generate = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const serve = handler(engine);
  const pending = serve(request());
  while (!finish) await new Promise((resolve) => setImmediate(resolve));
  const busy = await serve(request());
  assert.equal(busy.status, 429);
  assert.equal(busy.headers.get('retry-after'), '1');
  assert.equal((await serve(new Request('https://voice.example/health'))).status, 200);
  finish({ sourceText: input.text });
  assert.equal((await pending).status, 200);
  engine.generate = fake().generate;
  assert.equal((await serve(request())).status, 200);
});

test('deadline does not unlock a still-running native request', async () => {
  let finish;
  const engine = fake();
  engine.generate = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const serve = handler(engine, { deadlineMs: 15 });
  const holdEventLoop = setTimeout(() => {}, 1_000);
  try {
    const expired = await serve(request());
    assert.equal(expired.status, 504);
    assert.equal((await serve(request())).status, 429);
    finish({ sourceText: input.text });
    await new Promise((resolve) => setImmediate(resolve));
    engine.generate = fake().generate;
    assert.equal((await serve(request())).status, 200);
  } finally {
    clearTimeout(holdEventLoop);
  }
});

test('deadline cancels an incomplete request body and frees the request slot', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    cancel() {
      canceled = true;
    },
  });
  const serve = handler(fake(), { deadlineMs: 15 });
  const holdEventLoop = setTimeout(() => {}, 1_000);
  try {
    const response = await serve(
      new Request('https://voice.example/v1/narrate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: stream,
        duplex: 'half',
      }),
    );
    assert.equal(response.status, 504);
    assert.equal(canceled, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await serve(request())).status, 200);
  } finally {
    clearTimeout(holdEventLoop);
  }
});

test('ambiguous phoneme alignment stays an explicit error', async () => {
  const engine = fake();
  engine.generate = async () => {
    const error = new Error('Cannot align this passage.');
    error.code = 'PHONEME_ALIGNMENT';
    throw error;
  };
  const response = await handler(engine)(request());
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, 'PHONEME_ALIGNMENT');
});

test('unexpected model errors do not disclose passages, paths or secrets', async () => {
  const engine = fake();
  engine.generate = async () => {
    throw new Error(`private ${token} /private/model`);
  };
  const response = await handler(engine)(request());
  const body = await response.text();
  assert.equal(response.status, 500);
  assert.ok(!body.includes(token));
  assert.ok(!body.includes('/private'));
});

test('oversized generated responses are rejected before sending', async () => {
  const engine = fake();
  engine.generate = async () => ({ audioBase64: 'a'.repeat(4_000_001) });
  assert.equal((await handler(engine)(request())).status, 422);
});

test('WAV encoder preserves exact frame count and signed PCM boundaries', () => {
  const wav = pcmToWav(Float32Array.of(-1, -0.5, 0, 0.5, 1));
  assert.equal(wav.length, 54);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt32LE(40), 10);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => wav.readInt16LE(44 + i * 2)),
    [-32768, -16384, 0, 16384, 32767],
  );
  assert.throws(() => pcmToWav(Float32Array.of(NaN)), /non-finite/);
  assert.throws(() => pcmToWav(new Float32Array()), /one sample/);
});

test('public voice list never includes the bearer token', async () => {
  const response = await handler()(new Request('https://voice.example/v1/voices'));
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.ok(!text.includes(token));
  assert.equal(JSON.parse(text).voices.length, 7);
});
