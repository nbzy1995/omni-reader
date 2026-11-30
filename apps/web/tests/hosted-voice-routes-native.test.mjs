import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET as voices } from '../app/api/voices/route.ts';
import { GET as health } from '../app/api/voice/health/route.ts';
import { POST as narrate } from '../app/api/voice/v1/narrate/route.ts';
import { POST as warmup } from '../app/api/voice/v1/warmup/route.ts';

// Mocked transport/validation tests. Actual native synthesis is tested separately
// by apps/voice-server/scripts/benchmark.mjs and the isolated-function HTTP smoke test.
const names = ['CADENCE_HOSTED_TTS_URL', 'CADENCE_HOSTED_TTS_TOKEN', 'ELEVENLABS_API_KEY'];
const originalEnv = Object.fromEntries(names.map((name) => [name, process.env[name]]));
const originalFetch = globalThis.fetch;
const base = 'https://native-voice.example';
const token = 'test-native-server-token-at-least-32-characters';
const origin = 'https://reader.example';
const input = { text: 'Hello world.', model: 'kokoro', voice: 'af_heart', instruction: '' };
function reset() {
  process.env.CADENCE_HOSTED_TTS_URL = base;
  process.env.CADENCE_HOSTED_TTS_TOKEN = token;
  process.env.ELEVENLABS_API_KEY = 'eleven-should-not-be-used';
  globalThis.fetch = async () => {
    throw new Error('No real network calls in proxy tests');
  };
}
function request(body = {}, { headers = {}, signal, route = 'narrate' } = {}) {
  return new Request(`${origin}/api/voice/v1/${route}`, {
    method: 'POST',
    signal,
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ ...input, ...body }),
  });
}
function result(overrides = {}) {
  const bytes = Buffer.alloc(48_044);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVE', 8);
  bytes.write('fmt ', 12);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24_000, 24);
  bytes.writeUInt32LE(48_000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(48_000, 40);
  return {
    sourceText: input.text,
    model: 'kokoro',
    mimeType: 'audio/wav',
    audioBase64: bytes.toString('base64'),
    duration: 1,
    timing: 'model',
    timings: [
      { start: 0.05, end: 0.4, charStart: 0, charEnd: 5 },
      { start: 0.5, end: 0.9, charStart: 6, charEnd: 12 },
    ],
    ...overrides,
  };
}

try {
  await test('Native catalog wins only when both server fields exist and never returns them', async () => {
    reset();
    const response = await voices();
    const text = await response.text();
    const data = JSON.parse(text);
    assert.equal(data.hosted.provider, 'Cadence native voice');
    assert.equal(data.hosted.supportsWarmup, true);
    assert.equal(data.hosted.available, true);
    assert.deepEqual(
      data.hosted.models.map((model) => model.id),
      ['kokoro'],
    );
    assert.equal(data.hosted.voices.length, 7);
    assert.ok(!text.includes(base));
    assert.ok(!text.includes(token));
    delete process.env.CADENCE_HOSTED_TTS_URL;
    delete process.env.CADENCE_HOSTED_TTS_TOKEN;
    const fallback = await (await voices()).json();
    assert.equal(fallback.hosted.provider, 'ElevenLabs');
    assert.equal(fallback.hosted.supportsWarmup, false);
  });

  await test('Any incomplete native setting retains unavailable Kokoro without another provider call', async () => {
    reset();
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('Incomplete configuration must not fetch');
    };
    for (const [url, secret] of [
      [base, undefined],
      [undefined, token],
      ['', undefined],
      [undefined, ''],
      [' ', token],
      [base, ''],
      ['', ''],
    ]) {
      if (url === undefined) delete process.env.CADENCE_HOSTED_TTS_URL;
      else process.env.CADENCE_HOSTED_TTS_URL = url;
      if (secret === undefined) delete process.env.CADENCE_HOSTED_TTS_TOKEN;
      else process.env.CADENCE_HOSTED_TTS_TOKEN = secret;
      const data = await (await voices()).json();
      assert.equal(data.hosted.provider, 'Cadence native voice');
      assert.equal(data.hosted.available, false);
      assert.deepEqual(
        data.hosted.models.map((model) => model.id),
        ['kokoro'],
      );
      assert.equal((await narrate(request())).status, 503);
      assert.equal((await health()).status, 503);
      assert.equal((await warmup(request({}, { route: 'warmup' }))).status, 503);
    }
    assert.equal(calls, 0);
  });

  await test('Invalid native configuration stays unavailable without switching selected model or fetching', async () => {
    reset();
    for (const url of [
      'http://native.example',
      'https://user:password@native.example',
      'https://native.example?url=other',
      'not a URL',
    ]) {
      process.env.CADENCE_HOSTED_TTS_URL = url;
      const data = await (await voices()).json();
      assert.equal(data.hosted.available, false);
      assert.equal(data.hosted.models[0].id, 'kokoro');
      assert.equal((await narrate(request())).status, 503);
    }
  });

  await test('Native requests require reader Origin and reject invalid passages before fetching', async () => {
    reset();
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('No call expected');
    };
    for (const headers of [
      { Origin: '' },
      { Origin: 'https://evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ])
      assert.equal((await narrate(request({}, { headers }))).status, 403);
    for (const body of [
      { text: '' },
      { text: '\ud800' },
      { text: 'a'.repeat(1201) },
      { model: 'qwen' },
      { voice: '../file' },
      { instruction: 'Use another text' },
    ])
      assert.equal((await narrate(request(body))).status, 422);
    assert.equal((await narrate(request({ text: 'a'.repeat(17_000) }))).status, 413);
    assert.equal(calls, 0);
  });

  await test('Proxy uses only the configured URL/token and preserves generated PCM and exact source', async () => {
    reset();
    let sent;
    const expected = result();
    globalThis.fetch = async (url, options) => {
      sent = { url, options };
      return Response.json(expected);
    };
    const response = await narrate(
      request({ endpoint: 'https://evil.example', apiKey: 'client-key' }),
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(sent.url, `${base}/v1/narrate`);
    assert.equal(sent.options.redirect, 'error');
    assert.equal(sent.options.headers.Authorization, `Bearer ${token}`);
    assert.deepEqual(JSON.parse(sent.options.body), input);
    assert.equal(data.sourceText, input.text);
    assert.equal(data.audioBase64, expected.audioBase64);
    assert.deepEqual(data.timings, expected.timings);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });

  await test('Changed text, model, malformed WAV, false duration and bad timing fail closed', async () => {
    reset();
    for (const change of [
      { sourceText: 'Changed words.' },
      { model: 'different' },
      { audioBase64: 'AAAA' },
      { duration: 2 },
      { timings: [] },
      { timing: 'none' },
      { timings: [{ start: 0, end: 2, charStart: 0, charEnd: 5 }] },
      { timings: [{ start: 0, end: 0.5, charStart: 0, charEnd: 13 }] },
      {
        timings: [
          { start: 0.5, end: 0.9, charStart: 6, charEnd: 12 },
          { start: 0, end: 0.4, charStart: 0, charEnd: 5 },
        ],
      },
    ]) {
      globalThis.fetch = async () => Response.json(result(change));
      assert.equal((await narrate(request())).status, 502);
    }
  });

  await test('UTF-16 source boundaries cannot split a surrogate pair', async () => {
    reset();
    const text = 'Hi 🐇.';
    globalThis.fetch = async () =>
      Response.json(
        result({
          sourceText: text,
          timings: [
            { start: 0, end: 0.1, charStart: 0, charEnd: 2 },
            { start: 0.2, end: 0.5, charStart: 3, charEnd: 4 },
          ],
        }),
      );
    assert.equal((await narrate(request({ text }))).status, 502);
    globalThis.fetch = async () =>
      Response.json(
        result({
          sourceText: text,
          timings: [
            { start: 0, end: 0.1, charStart: 0, charEnd: 2 },
            { start: 0.2, end: 0.5, charStart: 3, charEnd: 6 },
          ],
        }),
      );
    assert.equal((await narrate(request({ text }))).status, 200);
  });

  await test('Exact sourceText cannot hide missing leading, interior, or trailing Unicode letter/number coverage', async () => {
    reset();
    const cases = [
      { text: 'Hello world.', spans: [[6, 11]] },
      { text: 'Hello world.', spans: [[0, 5]] },
      {
        text: 'ab cd',
        spans: [
          [0, 1],
          [3, 5],
        ],
      },
      {
        text: 'A １２٣½Ⅷ B',
        spans: [
          [0, 1],
          [8, 9],
        ],
      },
      {
        text: 'A 𝒜 B',
        spans: [
          [0, 1],
          [5, 6],
        ],
      },
      { text: '甲 乙', spans: [[0, 1]] },
    ];
    for (const { text, spans } of cases) {
      const timings = spans.map(([charStart, charEnd], index) => ({
        charStart,
        charEnd,
        start: 0.1 + index * 0.3,
        end: 0.2 + index * 0.3,
      }));
      globalThis.fetch = async () => Response.json(result({ sourceText: text, timings }));
      const response = await narrate(request({ text }));
      assert.equal(response.status, 502, text);
      assert.equal((await response.json()).code, 'VOICE_ALIGNMENT');
    }
  });

  await test('Complete Unicode letter/number coverage allows original punctuation and whitespace gaps without inventing spans', async () => {
    reset();
    const text = ' \t“Hello”— ۱۲٣…world! \n';
    const timings = ['Hello', '۱۲٣', 'world'].map((word, index) => ({
      charStart: text.indexOf(word),
      charEnd: text.indexOf(word) + word.length,
      start: 0.1 + index * 0.3,
      end: 0.2 + index * 0.3,
    }));
    const expected = result({ sourceText: text, timings });
    globalThis.fetch = async () => Response.json(expected);
    const response = await narrate(request({ text }));
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.sourceText, text);
    assert.deepEqual(data.timings, timings);
    assert.equal(data.audioBase64, expected.audioBase64);
  });

  await test('Native warmup confirms exact selected model/voice without returning audio or server metadata', async () => {
    reset();
    let sent;
    globalThis.fetch = async (url, options) => {
      sent = { url, options };
      return Response.json({
        ok: true,
        ready: true,
        primed: true,
        model: 'kokoro',
        voice: 'af_heart',
        warmupSeconds: 3.2,
        private: token,
      });
    };
    const response = await warmup(request({}, { route: 'warmup' }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(sent.url, `${base}/v1/warmup`);
    assert.deepEqual(JSON.parse(sent.options.body), {
      model: 'kokoro',
      voice: 'af_heart',
      prime: true,
    });
    assert.deepEqual(data, {
      ok: true,
      ready: true,
      primed: true,
      model: 'kokoro',
      voice: 'af_heart',
      warmupSeconds: 3.2,
    });
  });

  await test('Native health exposes only sanitized readiness fields', async () => {
    reset();
    globalThis.fetch = async (url) => {
      assert.equal(url, `${base}/health`);
      return Response.json({ ok: true, ready: false, token, endpoint: base, detail: 'private' });
    };
    const response = await health();
    const text = await response.text();
    const data = JSON.parse(text);
    assert.equal(response.status, 200);
    assert.equal(data.ok, true);
    assert.equal(data.ready, false);
    assert.ok(!text.includes(token));
    assert.ok(!text.includes(base));
    assert.ok(!text.includes('private'));
  });

  await test('Backend errors preserve actionable limit/busy codes without reflecting raw messages', async () => {
    reset();
    for (const [status, code, expectedStatus, expectedCode] of [
      [401, 'UNAUTHORIZED', 503, 'VOICE_BACKEND_UNAVAILABLE'],
      [429, 'VOICE_BUSY', 429, 'VOICE_BUSY'],
      [422, 'PHONEME_LIMIT', 422, 'PHONEME_LIMIT'],
      [422, 'PHONEME_ALIGNMENT', 422, 'PHONEME_ALIGNMENT'],
    ]) {
      globalThis.fetch = async () =>
        Response.json({ code, detail: `secret ${token} ${base}` }, { status });
      const response = await narrate(request());
      const text = await response.text();
      assert.equal(response.status, expectedStatus);
      assert.equal(JSON.parse(text).code, expectedCode);
      assert.ok(!text.includes(token));
      assert.ok(!text.includes(base));
    }
  });

  await test('Oversized upstream response headers are rejected before retaining payloads', async () => {
    reset();
    globalThis.fetch = async () => new Response('{}', { headers: { 'Content-Length': '4000001' } });
    assert.equal((await narrate(request())).status, 502);
  });

  await test('Already canceled source never reaches inference, in-flight cancel aborts backend request', async () => {
    reset();
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('No call expected');
    };
    const before = new AbortController();
    before.abort();
    assert.equal((await narrate(request({}, { signal: before.signal }))).status, 499);
    assert.equal(calls, 0);
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    let backendAborted = false;
    globalThis.fetch = async (_url, options) =>
      new Promise((_, reject) => {
        options.signal.addEventListener(
          'abort',
          () => {
            backendAborted = true;
            reject(new DOMException('Canceled', 'AbortError'));
          },
          { once: true },
        );
        started();
      });
    const controller = new AbortController();
    const pending = narrate(request({}, { signal: controller.signal }));
    await ready;
    controller.abort();
    assert.equal((await pending).status, 499);
    assert.equal(backendAborted, true);
    globalThis.fetch = async () => Response.json(result());
    assert.equal((await narrate(request())).status, 200);
  });
} finally {
  globalThis.fetch = originalFetch;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
