/** Protocol/storage fixtures only; these do not establish ASR accuracy or audible speech. */
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { createHash } from 'node:crypto';
import { IDBFactory } from 'fake-indexeddb';
import { synthesize } from '../lib/reader/provider.ts';
import { combineNarrationParts } from '../lib/reader/audio-cache.ts';
import {
  commitPreparedPart,
  openPreparedChapter,
  readPreparedChapter,
  readPreparedPart,
  validatePreparedChapter,
} from '../lib/reader/prepared-audio.ts';

const previous = { indexedDB: globalThis.indexedDB, fetch: globalThis.fetch };
globalThis.indexedDB = new IDBFactory();
after(() => Object.assign(globalThis, previous));
const hash = (data) => createHash('sha256').update(data).digest('hex');
let serial = 0;
function fixture(text = '“Wait,” said Alice.\n\nThen she turned—slowly—and opened the book.') {
  const rate = 8000,
    frames = 800;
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
  for (let i = 44; i < bytes.length; i += 2) view.setInt16(i, 2400, true);
  const words = [...text.matchAll(/\S+/gu)];
  const result = {
    audio: new Blob([bytes], { type: 'audio/wav' }),
    duration: frames / rate,
    timing: 'verified-passage',
    timings: [],
    model: 'qwen3-0.6b',
    passageFallback: {
      reason: 'word-alignment-unavailable',
      granularity: 'passage',
      charStart: 0,
      charEnd: text.length,
      verification: {
        method: 'independent-unprompted-asr-lexical-agreement',
        sourcePromptUsed: false,
        completeLexicalAgreement: true,
        sourceSha256: hash(text),
        audioSha256: hash(bytes),
        pcmFloat32Sha256: hash(new Uint8Array(new Float32Array(frames).fill(2400 / 32768).buffer)),
        wordCount: words.length,
      },
    },
  };
  return {
    bytes,
    result,
    text,
    start: 0,
    end: words.length,
    charOffset: 0,
    wordOffsets: words.map((match) => ({ start: match.index, end: match.index + match[0].length })),
  };
}
async function chapter(input) {
  return openPreparedChapter({
    documentId: `verified-${++serial}`,
    sectionId: 'first',
    sourceText: input.text,
    start: 0,
    end: input.end,
    synthesisIdentity: 'verification-fixture',
  });
}
async function transport(input, mutate = () => {}) {
  const body = {
    ...input.result,
    audio: undefined,
    sourceText: input.text,
    audioBase64: Buffer.from(input.bytes).toString('base64'),
  };
  mutate(body);
  globalThis.fetch = async () => Response.json(body);
  return synthesize(input.text, {
    endpoint: 'http://127.0.0.1:8765',
    model: 'qwen3-0.6b',
    voice: 'Ryan',
  });
}

test('provider preserves verified passage mode with exact source and WAV hashes, and no fabricated word times', async () => {
  const input = fixture();
  const result = await transport(input);
  assert.equal(result.timing, 'verified-passage');
  assert.deepEqual(result.timings, []);
  assert.deepEqual(result.passageFallback, input.result.passageFallback);
  assert.equal(hash(new Uint8Array(await result.audio.arrayBuffer())), hash(input.bytes));
});

test('provider rejects missing, prompted or incomplete speech verification and any invented word timing', async () => {
  for (const mutate of [
    (body) => delete body.passageFallback,
    (body) => {
      body.passageFallback.verification.completeLexicalAgreement = false;
    },
    (body) => {
      body.passageFallback.verification.sourcePromptUsed = true;
    },
    (body) => {
      body.timings = [{ start: 0, end: 0.1, charStart: 0, charEnd: 4 }];
    },
    (body) => {
      delete body.sourceText;
    },
  ])
    await assert.rejects(transport(fixture(), mutate), /verify the complete source/);
});

test('provider binds approval to the exact original source and PCM transport', async () => {
  await assert.rejects(
    transport(fixture(), (body) => {
      body.passageFallback.verification.sourceSha256 = 'f'.repeat(64);
    }),
    /exact source/,
  );
  await assert.rejects(
    transport(fixture(), (body) => {
      body.audioBase64 = Buffer.from(new Uint8Array(80).fill(1)).toString('base64');
    }),
    /changed after speech verification/,
  );
});

test('verified passage preparation and disk reload retain original bytes and no word timing claims', async () => {
  const input = fixture('𐐀lice turned—slowly—and read.');
  const saved = await commitPreparedPart(await chapter(input), input);
  assert.equal(saved.complete, true);
  const reloaded = await validatePreparedChapter(await readPreparedChapter(saved.key));
  assert.equal(reloaded.complete, true);
  const part = reloaded.parts[0],
    result = await readPreparedPart(reloaded, part, undefined, true);
  assert.equal(part.timing, 'verified-passage');
  assert.deepEqual(part.timings, []);
  assert.equal(result.passageFallback.charEnd, input.text.length);
  assert.equal(hash(new Uint8Array(await result.audio.arrayBuffer())), hash(input.bytes));
});

test('preparation refuses an omission failure and rejects proof attached to different source', async () => {
  const input = fixture();
  input.result.passageFallback.verification.completeLexicalAgreement = false;
  await assert.rejects(commitPreparedPart(await chapter(input), input), /no complete independent/);
  const changed = fixture();
  changed.text = changed.text.replace('Alice', 'Agnes');
  await assert.rejects(commitPreparedPart(await chapter(changed), changed), /exact source/);
});

test('whole verified passages cannot be joined or cropped under one verification claim', async () => {
  const a = fixture(),
    b = fixture('Ready to read.');
  const one = await combineNarrationParts([{ result: a.result, charOffset: 0 }]);
  assert.deepEqual(new Uint8Array(await one.audio.arrayBuffer()), a.bytes);
  await assert.rejects(
    combineNarrationParts([
      { result: a.result, charOffset: 0 },
      { result: b.result, charOffset: a.text.length },
    ]),
    /complete original clip/,
  );
  await assert.rejects(
    combineNarrationParts([{ result: a.result, charOffset: 1 }]),
    /complete original clip/,
  );
});
