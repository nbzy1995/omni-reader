import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GET as voices } from '../app/api/voices/route.ts';
import { GET as health } from '../app/api/voice/health/route.ts';
import { POST } from '../app/api/voice/v1/narrate/route.ts';

// These are contract tests against a mocked provider, never live voice evidence.
const originalFetch = globalThis.fetch;
const envNames = [
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_VOICE_ID',
  'ELEVENLABS_VOICE_NAME',
  'CADENCE_HOSTED_TTS_URL',
  'CADENCE_HOSTED_TTS_TOKEN',
];
const originalEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
const VOICE = 'JBFqnCBsd6RMkjVDRZzb';
const MODEL = 'eleven_flash_v2_5';
const ORIGIN = 'https://cadence.example';

function reset() {
  delete process.env.CADENCE_HOSTED_TTS_URL;
  delete process.env.CADENCE_HOSTED_TTS_TOKEN;
  process.env.ELEVENLABS_API_KEY = 'test-key-not-a-real-provider-secret';
  delete process.env.ELEVENLABS_VOICE_ID;
  delete process.env.ELEVENLABS_VOICE_NAME;
  globalThis.fetch = async () => {
    throw new Error('Unexpected network call in mocked test');
  };
}

function request(body = {}, options = {}) {
  return new Request(`${ORIGIN}/api/voice/v1/narrate`, {
    method: 'POST',
    signal: options.signal,
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: JSON.stringify({
      text: 'Hello world.',
      model: MODEL,
      voice: VOICE,
      instruction: '',
      ...body,
    }),
  });
}

function pcm(frames, seed = 5) {
  const bytes = new Uint8Array(frames * 2);
  const data = new DataView(bytes.buffer);
  for (let frame = 0; frame < frames; frame++)
    data.setInt16(frame * 2, ((frame * seed) % 16_384) - 8_192, true);
  return bytes;
}

function alignment(text, start = 0, step = 0.01) {
  const characters = Array.from(text);
  return {
    characters,
    character_start_times_seconds: characters.map((_, index) => start + index * step),
    character_end_times_seconds: characters.map((_, index) => start + (index + 1) * step),
  };
}

function chunk(text, bytes = pcm(6_000), start = 0) {
  return {
    audio_base64: Buffer.from(bytes).toString('base64'),
    alignment: text === null ? null : alignment(text, start),
  };
}

function providerResponse(chunks, fragmentSizes = [73, 1, 1024, 19]) {
  const data = new TextEncoder().encode(chunks.map((item) => JSON.stringify(item)).join('\r\n'));
  let offset = 0;
  let index = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (offset >= data.length) {
          controller.close();
          return;
        }
        const size = fragmentSizes[index++ % fragmentSizes.length];
        controller.enqueue(data.slice(offset, offset + size));
        offset += size;
      },
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );
}

try {
  await test('Hosted capability and health remain explicitly unavailable without a server key; no provider request', async () => {
    reset();
    delete process.env.ELEVENLABS_API_KEY;
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      throw new Error('No provider call expected');
    };
    const capabilities = await (await voices()).json();
    assert.equal(capabilities.hosted.available, false);
    assert.deepEqual(
      capabilities.hosted.models.map((item) => item.id),
      [MODEL, 'eleven_multilingual_v2'],
    );
    assert.equal((await health()).status, 503);
    const response = await POST(request());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'VOICE_NOT_CONFIGURED');
    assert.equal(calls, 0);
  });

  await test('Public config returns safe IDs/labels and never secrets; unsafe configured voice disables service', async () => {
    reset();
    process.env.ELEVENLABS_VOICE_ID = '1234567890abcdefghij';
    process.env.ELEVENLABS_VOICE_NAME = 'Reader\nvoice';
    const response = await voices();
    const text = await response.text();
    const data = JSON.parse(text);
    assert.equal(data.hosted.available, true);
    assert.deepEqual(data.hosted.voices, [{ id: '1234567890abcdefghij', label: 'Reader voice' }]);
    assert.ok(!text.includes(process.env.ELEVENLABS_API_KEY));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    process.env.ELEVENLABS_VOICE_ID = 'https://elsewhere.invalid/voice';
    assert.deepEqual((await (await voices()).json()).hosted.voices, []);
    assert.equal((await health()).status, 503);
  });

  await test('Wrong, absent, null, and cross-site Origins are rejected before provider calls', async () => {
    reset();
    for (const headers of [
      { Origin: 'https://evil.invalid' },
      { Origin: '' },
      { Origin: 'null' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const response = await POST(request({}, { headers }));
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, 'VOICE_ORIGIN');
    }
  });

  await test('Invalid input, unsupported model/voice/instruction, and malformed JSON fail before synthesis', async () => {
    reset();
    for (const body of [
      { text: '' },
      { text: ' \n ' },
      { text: 'a'.repeat(3_001) },
      { text: 'bad\u0000text' },
      { text: '\ud800' },
      { model: 'arbitrary-model' },
      { voice: 'https://evil.invalid' },
      { instruction: 'Read another text' },
      { previousText: 'a'.repeat(1_001) },
    ]) {
      assert.equal((await POST(request(body))).status, 422, JSON.stringify(body).slice(0, 70));
    }
    assert.equal(
      (await POST(request({}, { headers: { 'Content-Type': 'text/plain' } }))).status,
      415,
    );
    assert.equal(
      (await POST(request({}, { headers: { 'Content-Length': '500000' } }))).status,
      413,
    );
    assert.equal((await POST(request({ extra: 'x'.repeat(30_000) }))).status, 413);
    const malformed = new Request(`${ORIGIN}/api/voice/v1/narrate`, {
      method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: '{',
    });
    assert.equal((await POST(malformed)).status, 400);
  });

  await test('Fragmented NDJSON preserves exact PCM, source Unicode, model, and original character timings', async () => {
    reset();
    const text = 'Hello 😊 world.';
    const first = pcm(6_000, 3);
    const second = pcm(6_000, 7);
    let upstreamURL;
    let upstreamOptions;
    globalThis.fetch = async (url, options) => {
      upstreamURL = url;
      upstreamOptions = options;
      return providerResponse(
        [chunk('Hello 😊 ', first), chunk('world.', second, 0.25)],
        [1, 2, 7, 4096],
      );
    };
    const response = await POST(
      request({
        text,
        previousText: 'Before.',
        nextText: 'After.',
        endpoint: 'http://127.0.0.1/private',
      }),
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(
      upstreamURL,
      `https://api.elevenlabs.io/v1/text-to-speech/${VOICE}/stream/with-timestamps?output_format=pcm_24000`,
    );
    assert.equal(upstreamOptions.redirect, 'error');
    assert.equal(upstreamOptions.headers['xi-api-key'], process.env.ELEVENLABS_API_KEY);
    assert.deepEqual(JSON.parse(upstreamOptions.body), {
      text,
      model_id: MODEL,
      previous_text: 'Before.',
      next_text: 'After.',
    });
    assert.equal(data.sourceText, text);
    assert.equal(data.model, MODEL);
    assert.equal(data.timing, 'model');
    assert.equal(data.duration, 0.5);
    assert.equal(data.mimeType, 'audio/wav');
    const wav = Buffer.from(data.audioBase64, 'base64');
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    assert.equal(wav.readUInt32LE(40), 24_000);
    assert.equal(wav.readUInt32LE(24), 24_000);
    assert.equal(wav.readUInt16LE(22), 1);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.deepEqual(wav.subarray(44), Buffer.concat([first, second]));
    assert.deepEqual(data.timings, [
      { start: 0, end: 0.05, charStart: 0, charEnd: 5 },
      { start: 0.06, end: 0.07, charStart: 6, charEnd: 8 },
      { start: 0.25, end: 0.31, charStart: 9, charEnd: 15 },
    ]);
    assert.ok(!JSON.stringify(data).includes(process.env.ELEVENLABS_API_KEY));
  });

  await test('Transport chunks may split PCM frames; actual complete PCM length determines duration', async () => {
    reset();
    const samples = pcm(2_400);
    globalThis.fetch = async () =>
      providerResponse([
        {
          audio_base64: Buffer.from(samples.subarray(0, 5)).toString('base64'),
          alignment: alignment('Hi'),
        },
        { audio_base64: Buffer.from(samples.subarray(5)).toString('base64'), alignment: null },
      ]);
    const response = await POST(request({ text: 'Hi' }));
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.duration, 0.1);
    assert.deepEqual(Buffer.from(data.audioBase64, 'base64').subarray(44), Buffer.from(samples));
  });

  await test('Unspaced CJK gets distinct source-word spans from real character timings', async () => {
    reset();
    const text = '你好世界';
    globalThis.fetch = async () => providerResponse([chunk(text)]);
    const response = await POST(request({ text }));
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.ok(data.timings.length >= 2);
    assert.equal(data.timings[0].charStart, 0);
    assert.equal(data.timings.at(-1).charEnd, text.length);
    for (const timing of data.timings) assert.equal(timing.start, timing.charStart * 0.01);
  });

  await test('Normalized alignment cannot replace changed or missing original source characters', async () => {
    reset();
    globalThis.fetch = async () =>
      providerResponse([{ ...chunk('Hi!'), normalized_alignment: alignment('Hello world.') }]);
    let response = await POST(request());
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'VOICE_SOURCE_MISMATCH');
    globalThis.fetch = async () => providerResponse([chunk('Hello')]);
    response = await POST(request());
    assert.equal(response.status, 502);
    assert.equal((await response.json()).code, 'VOICE_PROVIDER_ALIGNMENT');
    globalThis.fetch = async () =>
      providerResponse([{ ...chunk(null), normalized_alignment: alignment('Hello world.') }]);
    response = await POST(request());
    const data = await response.json();
    assert.equal(response.status, 200);
    assert.equal(data.timing, 'none');
    assert.deepEqual(data.timings, []);
  });

  await test('Backward/reset clocks, out-of-recording times, and inconsistent arrays never become highlights', async () => {
    reset();
    const badArrays = chunk('Hello world.');
    badArrays.alignment.character_end_times_seconds.pop();
    const tooLate = chunk('Hello world.');
    tooLate.alignment.character_end_times_seconds[11] = 9;
    const negative = chunk('Hello world.');
    negative.alignment.character_start_times_seconds[0] = -0.1;
    for (const chunks of [
      [chunk('Hello ', pcm(6_000)), chunk('world.', pcm(6_000), 0)],
      [badArrays],
      [tooLate],
      [negative],
    ]) {
      globalThis.fetch = async () => providerResponse(chunks);
      const response = await POST(request());
      assert.equal(response.status, 502);
      assert.equal((await response.json()).code, 'VOICE_PROVIDER_ALIGNMENT');
    }
  });

  await test('Malformed streams/base64, empty audio, and truncated PCM fail without reflecting provider data', async () => {
    reset();
    for (const makeResponse of [
      () => new Response('not JSON provider-private-detail'),
      () => providerResponse([{ audio_base64: '<invalid>', alignment: null }]),
      () => providerResponse([chunk(null, new Uint8Array())]),
      () => providerResponse([chunk(null, new Uint8Array([1, 2, 3]))]),
      () => new Response(null),
      () => new Response('x', { headers: { 'content-length': '999999999' } }),
    ]) {
      globalThis.fetch = async () => makeResponse();
      const response = await POST(request());
      assert.equal(response.status, 502);
      assert.ok(!(await response.text()).includes('provider-private-detail'));
    }
  });

  await test('Provider credentials/quota errors are actionable and never echo upstream secret/error bodies', async () => {
    reset();
    for (const [providerStatus, expectedStatus, code] of [
      [401, 503, 'VOICE_PROVIDER_AUTH'],
      [403, 503, 'VOICE_PROVIDER_AUTH'],
      [429, 429, 'VOICE_PROVIDER_LIMIT'],
      [500, 502, 'VOICE_PROVIDER_ERROR'],
    ]) {
      globalThis.fetch = async () =>
        new Response('private upstream body', { status: providerStatus });
      const response = await POST(request());
      const data = await response.json();
      assert.equal(response.status, expectedStatus);
      assert.equal(data.code, code);
      assert.ok(!JSON.stringify(data).includes('private upstream body'));
    }
  });

  await test('Client cancellation aborts the provider request and releases the in-flight slot', async () => {
    reset();
    const controller = new AbortController();
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    let providerSignal;
    globalThis.fetch = async (_url, options) => {
      providerSignal = options.signal;
      started();
      return await new Promise((_resolve, reject) =>
        options.signal.addEventListener(
          'abort',
          () => reject(new DOMException('cancelled', 'AbortError')),
          { once: true },
        ),
      );
    };
    const pending = POST(request({}, { signal: controller.signal }));
    await ready;
    controller.abort();
    const response = await pending;
    assert.equal(response.status, 499);
    assert.equal(providerSignal.aborted, true);
    globalThis.fetch = async () => providerResponse([chunk('Hello world.')]);
    assert.equal((await POST(request())).status, 200);
  });

  await test('Per-worker concurrent memory use is bounded and slots are released after completion', async () => {
    reset();
    const releases = [];
    let allStarted;
    const ready = new Promise((resolve) => {
      allStarted = resolve;
    });
    globalThis.fetch = async () =>
      new Promise((resolve) => {
        releases.push(() => resolve(providerResponse([chunk('Hello world.')])));
        if (releases.length === 2) allStarted();
      });
    const pending = Array.from({ length: 2 }, () => POST(request()));
    await ready;
    const response = await POST(request());
    assert.equal(response.status, 429);
    assert.equal((await response.json()).code, 'VOICE_BUSY');
    releases.forEach((release) => release());
    assert.deepEqual(
      (await Promise.all(pending)).map((item) => item.status),
      [200, 200],
    );
    globalThis.fetch = async () => providerResponse([chunk('Hello world.')]);
    assert.equal((await POST(request())).status, 200);
  });
} finally {
  globalThis.fetch = originalFetch;
  for (const name of envNames) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
}
