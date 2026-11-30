import { strict as assert } from 'node:assert';
import { writeFile } from 'node:fs/promises';
import {
  audioCacheKey,
  audioInfo,
  combineNarrationParts,
  readPreparedAudio,
  savePreparedAudio,
  clearPreparedAudio,
} from '../lib/reader/audio-cache.ts';

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error) {
    results.push({ name, pass: false, error: String(error), stack: error.stack });
  }
}
function cc(view, offset, text) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}
function chunk(name, bytes) {
  const buffer = new ArrayBuffer(8 + bytes.length + (bytes.length % 2));
  const view = new DataView(buffer);
  cc(view, 0, name);
  view.setUint32(4, bytes.length, true);
  new Uint8Array(buffer, 8, bytes.length).set(bytes);
  return new Uint8Array(buffer);
}
function wav(
  data,
  { sampleRate = 24000, channels = 1, bits = 16, format = 1, junk = false, dataParts = null } = {},
) {
  const fmt = new ArrayBuffer(16);
  const f = new DataView(fmt);
  f.setUint16(0, format, true);
  f.setUint16(2, channels, true);
  f.setUint32(4, sampleRate, true);
  f.setUint32(8, (sampleRate * channels * bits) / 8, true);
  f.setUint16(12, (channels * bits) / 8, true);
  f.setUint16(14, bits, true);
  const chunks = [
    chunk('fmt ', new Uint8Array(fmt)),
    ...(junk ? [chunk('JUNK', new Uint8Array([4, 5, 6]))] : []),
    ...(dataParts || [data]).map((bytes) => chunk('data', bytes)),
  ];
  const buffer = new ArrayBuffer(12 + chunks.reduce((total, c) => total + c.length, 0));
  const view = new DataView(buffer);
  cc(view, 0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  cc(view, 8, 'WAVE');
  let offset = 12;
  for (const c of chunks) {
    new Uint8Array(buffer, offset, c.length).set(c);
    offset += c.length;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
function samples(count, first = 0) {
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i++) view.setInt16(i * 2, ((i * 1741 + first) % 60000) - 30000, true);
  return bytes;
}
function result(
  audio,
  timing = 'model',
  timings = [{ start: 0, end: 0.0005, charStart: 0, charEnd: 5 }],
) {
  return { audio, timing, timings, duration: 123.456, model: 'fixture-pcm' };
}
const identity = {
  documentId: 'book',
  sectionId: 'chapter',
  sourceText: 'Exact “text”.\n\nNext.',
  model: 'kokoro',
  voice: 'af_heart',
  instruction: '',
  endpoint: 'http://localhost:8765',
};

await test('SHA-256 cache identity is stable and separates exact text and every provider setting', async () => {
  const key = await audioCacheKey(identity);
  assert.match(key, /^sha256:[a-f0-9]{64}$/);
  assert.equal(await audioCacheKey({ ...identity }), key);
  for (const field of Object.keys(identity))
    assert.notEqual(
      await audioCacheKey({ ...identity, [field]: identity[field] + ' ' }),
      key,
      field,
    );
});

await test('PCM concatenation preserves every sample byte and derives duration from frames, not reported duration', async () => {
  const a = samples(24),
    b = samples(48, 1337);
  const combined = await combineNarrationParts([
    { result: result(wav(a, { junk: true })), charOffset: 0 },
    {
      result: result(wav(b), 'model', [{ start: 0.0002, end: 0.0015, charStart: 0, charEnd: 4 }]),
      charOffset: 7,
    },
  ]);
  const info = await audioInfo(combined.audio);
  assert.equal(info.frames, 72);
  assert.equal(info.dataBytes, 144);
  assert.equal(info.duration, 72 / 24000);
  assert.equal(combined.duration, 72 / 24000);
  assert.equal(combined.audio.size, 44 + a.length + b.length);
  assert.deepEqual(
    new Uint8Array(await combined.audio.slice(44).arrayBuffer()),
    new Uint8Array([...a, ...b]),
  );
  assert.ok(Math.abs(combined.timings[1].start - 0.0012) < 1e-12);
  assert.ok(Math.abs(combined.timings[1].end - 0.0025) < 1e-12);
  assert.equal(combined.timings[1].charStart, 7);
  assert.equal(combined.timings[1].charEnd, 11);
  assert.equal(combined.timing, 'model');
});

await test('Multiple data chunks and odd-sized RIFF metadata preserve PCM without inserted silence', async () => {
  const dataParts = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])];
  const combined = await combineNarrationParts([
    {
      result: result(
        wav(new Uint8Array(), { bits: 8, sampleRate: 8000, junk: true, dataParts }),
        'none',
        [],
      ),
      charOffset: 0,
    },
  ]);
  const info = await audioInfo(combined.audio);
  assert.equal(info.frames, 5);
  assert.equal(combined.audio.size, 50);
  assert.deepEqual(
    new Uint8Array(await combined.audio.slice(44, 49).arrayBuffer()),
    new Uint8Array([1, 2, 3, 4, 5]),
  );
});

await test('Forced-alignment metadata is preserved; missing timing disables the complete-chapter timing claim', async () => {
  const audio = wav(samples(24));
  const forced = await combineNarrationParts([
    { result: result(audio, 'forced-alignment'), charOffset: 0 },
  ]);
  assert.equal(forced.timing, 'forced-alignment');
  assert.equal(forced.timings.length, 1);
  const mixed = await combineNarrationParts([
    { result: result(audio), charOffset: 0 },
    { result: result(audio, 'none', []), charOffset: 8 },
  ]);
  assert.equal(mixed.timing, 'none');
  assert.deepEqual(mixed.timings, []);
  assert.equal((await audioInfo(mixed.audio)).frames, 48);
});

await test('Different sample rates, channels, or bit depths are rejected instead of converted', async () => {
  const a = { result: result(wav(samples(24))), charOffset: 0 };
  for (const options of [{ sampleRate: 22050 }, { channels: 2 }, { bits: 8 }]) {
    await assert.rejects(
      combineNarrationParts([a, { result: result(wav(samples(24), options)), charOffset: 8 }]),
      /different PCM formats or sample rates/,
    );
  }
});

await test('Truncated RIFF, out-of-bounds chunks, incomplete frames, and non-PCM data are rejected', async () => {
  const valid = wav(samples(24));
  await assert.rejects(audioInfo(valid.slice(0, valid.size - 1)), /RIFF length/);
  const beyond = await valid.arrayBuffer();
  new DataView(beyond).setUint32(40, 9999, true);
  await assert.rejects(audioInfo(new Blob([beyond])), /extends beyond/);
  await assert.rejects(audioInfo(wav(new Uint8Array([1, 2, 3]))), /incomplete PCM sample frame/);
  await assert.rejects(audioInfo(wav(samples(24), { format: 3 })), /uncompressed integer PCM/);
});

await test('Invalid format math, duplicate format chunks, and missing data are rejected', async () => {
  const invalid = await wav(samples(24)).arrayBuffer();
  new DataView(invalid).setUint32(28, 1, true);
  await assert.rejects(audioInfo(new Blob([invalid])), /frame size is invalid/);
  const original = new Uint8Array(await wav(samples(24)).arrayBuffer());
  const duplicate = new Uint8Array(original.length + 24);
  duplicate.set(original.slice(0, 36));
  duplicate.set(original.slice(12, 36), 36);
  duplicate.set(original.slice(36), 60);
  new DataView(duplicate.buffer).setUint32(4, duplicate.length - 8, true);
  await assert.rejects(audioInfo(new Blob([duplicate])), /duplicated/);
  const missing = original.slice(0, 36);
  new DataView(missing.buffer).setUint32(4, 28, true);
  await assert.rejects(audioInfo(new Blob([missing])), /missing its PCM format or audio data/);
});

await test('Word timings are bounded by actual frames and keep non-overlapping source offsets', async () => {
  const audio = wav(samples(24));
  await assert.rejects(
    combineNarrationParts([
      {
        result: result(audio, 'model', [{ start: 0, end: 0.002, charStart: 0, charEnd: 5 }]),
        charOffset: 0,
      },
    ]),
    /beyond the actual/,
  );
  await assert.rejects(
    combineNarrationParts([
      { result: result(audio), charOffset: 0 },
      { result: result(audio), charOffset: 3 },
    ]),
    /overlapping/,
  );
  await assert.rejects(
    combineNarrationParts([{ result: result(audio), charOffset: -1 }]),
    /invalid source-character offset/,
  );
  await assert.rejects(combineNarrationParts([]), /no narration passages/);
});

await test('Different model identities and incompatible timing labels are rejected', async () => {
  const audio = wav(samples(24));
  await assert.rejects(
    combineNarrationParts([
      { result: result(audio), charOffset: 0 },
      { result: { ...result(audio), model: 'another-model' }, charOffset: 8 },
    ]),
    /same speech model/,
  );
  await assert.rejects(
    combineNarrationParts([
      { result: result(audio), charOffset: 0 },
      { result: result(audio, 'forced-alignment'), charOffset: 8 },
    ]),
    /different timing methods/,
  );
});

await test('Unavailable browser storage rejects with an actionable error, without claiming a save', async () => {
  assert.equal(typeof globalThis.indexedDB, 'undefined');
  await assert.rejects(
    savePreparedAudio('unavailable', result(wav(samples(24)))),
    /IndexedDB enabled/,
  );
});

// A transactional IDB test double exercises success/abort handling. Browser persistence
// still requires the manual's real UI reload test; this is not that evidence.
const records = new Map();
let quota = false,
  commits = 0;
const db = {
  objectStoreNames: { contains: () => true },
  close() {},
  transaction(_name, mode) {
    const tx = { error: null, oncomplete: null, onerror: null, onabort: null };
    tx.abort = () => queueMicrotask(() => tx.onabort?.());
    tx.objectStore = () => ({
      get(key) {
        const request = {};
        queueMicrotask(() => {
          request.result = structuredClone(records.get(key));
          tx.oncomplete?.();
        });
        return request;
      },
      put(record) {
        queueMicrotask(() => {
          if (quota) {
            tx.error = new DOMException('full', 'QuotaExceededError');
            tx.onabort?.();
            return;
          }
          records.set(record.key, structuredClone(record));
          commits++;
          tx.oncomplete?.();
        });
      },
      delete(key) {
        queueMicrotask(() => {
          records.delete(key);
          commits++;
          tx.oncomplete?.();
        });
      },
    });
    return tx;
  },
};
globalThis.indexedDB = {
  open() {
    const request = { result: db };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  },
};

await test('Prepared audio Blob and timing metadata round-trip and delete after transactional completion', async () => {
  const input = await combineNarrationParts([{ result: result(wav(samples(24))), charOffset: 0 }]);
  assert.equal(await readPreparedAudio('round-trip'), null);
  const before = commits;
  await savePreparedAudio('round-trip', input);
  assert.equal(commits, before + 1);
  const saved = await readPreparedAudio('round-trip');
  assert.equal(saved.model, input.model);
  assert.equal(saved.duration, input.duration);
  assert.equal(saved.timing, input.timing);
  assert.deepEqual(saved.timings, input.timings);
  assert.deepEqual(
    new Uint8Array(await saved.audio.arrayBuffer()),
    new Uint8Array(await input.audio.arrayBuffer()),
  );
  await clearPreparedAudio('round-trip');
  assert.equal(await readPreparedAudio('round-trip'), null);
});

await test('Quota abort rejects save and leaves no false saved-cache entry', async () => {
  quota = true;
  await assert.rejects(
    savePreparedAudio('quota', result(wav(samples(24)))),
    /was not saved: browser storage is full/,
  );
  assert.equal(records.has('quota'), false);
  quota = false;
});

await test('Corrupt saved metadata is discarded instead of returning untrustworthy cached audio', async () => {
  records.set('corrupt', {
    ...result(wav(samples(24))),
    key: 'corrupt',
    schema: 1,
    savedAt: 0,
    duration: -1,
  });
  assert.equal(await readPreparedAudio('corrupt'), null);
  assert.equal(records.has('corrupt'), false);
});
delete globalThis.indexedDB;

const report = {
  at: new Date().toISOString(),
  scope:
    'Known PCM WAV bytes, exact offsets, deterministic cache identity, and transactional storage/error handling with an IDB test double. Does not substitute for browser reload/persistence QA.',
  results,
};
console.log(JSON.stringify(report, null, 2));
if (process.env.CADENCE_AUDIO_CACHE_REPORT)
  await writeFile(process.env.CADENCE_AUDIO_CACHE_REPORT, JSON.stringify(report, null, 2));
if (results.some((result) => !result.pass)) process.exitCode = 1;
