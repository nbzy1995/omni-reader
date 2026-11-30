import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  preparePhonemes,
  timingsFromDurations,
  PhonemeAlignmentError,
} from '../lib/reader/browser-phonemes.ts';
import { phonemize } from '../lib/reader/vendor/kokoro-phonemize.js';

// Real eSpeak-NG phonemization from the installed phonemizer@1.2.1. These tests
// exercise source mapping and known duration arithmetic, not fabricated TTS audio.
const vocab = JSON.parse(
  readFileSync(new URL('../public/models/kokoro/tokenizer.json', import.meta.url), 'utf8'),
).model.vocab;
const reverse = new Map(Object.entries(vocab).map(([phone, id]) => [BigInt(id), phone]));
const expectedIds = async (text, language = 'a') => [
  0n,
  ...Array.from(await phonemize(text, language))
    .filter((phone) => Object.hasOwn(vocab, phone))
    .map((phone) => BigInt(vocab[phone])),
  0n,
];
const groupText = (text, result) =>
  result.groups.map((group) => text.slice(group.charStart, group.charEnd));
const groupPhones = (result, index) =>
  Array.from(
    result.ids.slice(result.groups[index].tokenStart, result.groups[index].tokenEnd),
    (id) => reverse.get(id),
  ).join('');

await test('Input IDs preserve whole-phrase pronunciation, including fused out/of source words', async () => {
  const text = 'A rabbit took the watch out of his pocket.';
  const result = await preparePhonemes(text, 'a', vocab);
  assert.ok(result.ids instanceof BigInt64Array);
  assert.deepEqual(Array.from(result.ids), await expectedIds(text));
  assert.equal(result.ids[0], 0n);
  assert.equal(result.ids.at(-1), 0n);
  assert.deepEqual(groupText(text, result), text.split(' '));
  const out = 5;
  const of = 6;
  assert.equal(
    result.groups[out].tokenEnd,
    result.groups[of].tokenStart,
    'Connected out/of speech has no inserted space token',
  );
  assert.equal(groupPhones(result, out), 'ˌaʊɾ');
  assert.equal(groupPhones(result, of), 'əv');
  const isolatedOut = await phonemize('out', 'a');
  assert.notEqual(
    groupPhones(result, out),
    isolatedOut,
    'The isolated reference never replaces natural phrase pronunciation',
  );
});

await test('Exact UTF-16 offsets preserve Unicode, emoji, quotes, and original whitespace', async () => {
  const text = ' \nHello\t😊  naïve café.\n';
  const result = await preparePhonemes(text, 'a', vocab);
  const expectedWords = [...text.matchAll(/\S+/gu)].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
  assert.deepEqual(
    result.groups.map((group) => [group.charStart, group.charEnd]),
    expectedWords.map((word) => [word.start, word.end]),
  );
  assert.deepEqual(
    groupText(text, result),
    expectedWords.map((word) => word.text),
  );
  assert.equal(
    result.groups[1].charEnd - result.groups[1].charStart,
    2,
    'One emoji occupies two UTF-16 units',
  );
  assert.deepEqual(Array.from(result.ids), await expectedIds(text));
});

await test('Number/currency expansion keeps one original source group with all actual expansion phones', async () => {
  const text = 'Dr. Smith paid $10.50 in 1999.';
  const result = await preparePhonemes(text, 'a', vocab);
  assert.deepEqual(groupText(text, result), ['Dr.', 'Smith', 'paid', '$10.50', 'in', '1999.']);
  const money = result.groups[3];
  assert.ok(
    money.tokenEnd - money.tokenStart > text.slice(money.charStart, money.charEnd).length * 3,
  );
  assert.ok(
    groupPhones(result, 3).includes(' '),
    'Expanded currency has genuine internal word/space tokens',
  );
  assert.deepEqual(Array.from(result.ids), await expectedIds(text));
});

await test('Published tokenizer normalization handles ordinary syllabic consonants and parentheses', async () => {
  const text = '(Perhaps it was written somewhere.)';
  const raw = await phonemize(text, 'a');
  assert.ok(raw.includes('\u0329'));
  assert.equal(vocab['\u0329'], undefined);
  const result = await preparePhonemes(text, 'a', vocab);
  assert.deepEqual(Array.from(result.ids), await expectedIds(text));
  assert.deepEqual(groupText(text, result), ['(Perhaps', 'it', 'was', 'written', 'somewhere.)']);
});

await test('Silent layout bullets and fill-in blanks receive no invented source timings', async () => {
  const text = 'Names: Alice • Bob; phone: _________________';
  const result = await preparePhonemes(text, 'a', vocab);
  assert.deepEqual(groupText(text, result), ['Names:', 'Alice', 'Bob;', 'phone:']);
  assert.deepEqual(Array.from(result.ids), await expectedIds(text));
  const frames = new Array(result.ids.length).fill(2);
  const timings = timingsFromDurations(result.groups, frames, (frames.length * 2) / 40);
  assert.equal(timings.length, 4);
  assert.ok(
    timings.every((timing) => !/^[•_]+$/u.test(text.slice(timing.charStart, timing.charEnd))),
  );
});

await test('British linking sounds remain inside source groups without changing phrase IDs', async () => {
  for (const text of ['idea of', 'far away', 'a car is here']) {
    const result = await preparePhonemes(text, 'b', vocab);
    assert.deepEqual(Array.from(result.ids), await expectedIds(text, 'b'));
    assert.deepEqual(groupText(text, result), text.split(' '));
  }
});

await test('Ambiguous source ownership is an explicit error instead of made-up word timing', async () => {
  await assert.rejects(
    preparePhonemes('there are', 'b', vocab),
    (error) =>
      error instanceof PhonemeAlignmentError &&
      error.code === 'PHONEME_ALIGNMENT' &&
      /more than one possible source-word boundary/.test(error.message),
  );
});

await test('Over-510 phrases reject without truncating any source text or input IDs', async () => {
  await assert.rejects(
    preparePhonemes('extraordinary '.repeat(100), 'a', vocab),
    (error) =>
      error instanceof PhonemeAlignmentError &&
      error.code === 'PHONEME_LIMIT' &&
      /model accepts at most 510/.test(error.message) &&
      /No text was truncated/.test(error.message),
  );
});

await test('Empty/invalid text, unknown language, and corrupt vocabulary fail explicitly', async () => {
  for (const [text, language, dictionary] of [
    [' \n ', 'a', vocab],
    ['bad\ud800', 'a', vocab],
    ['bad\u0000text', 'a', vocab],
    ['Hello', 'z', vocab],
    ['Hello', 'a', { ...vocab, $: 4 }],
    ['Hello', 'a', { ...vocab, h: NaN }],
  ]) {
    await assert.rejects(preparePhonemes(text, language, dictionary), PhonemeAlignmentError);
  }
});

await test('Known frames reproduce Kokoro BOS -3 correction and true space midpoint boundaries', () => {
  const groups = [
    { charStart: 0, charEnd: 3, tokenStart: 1, tokenEnd: 3 },
    { charStart: 4, charEnd: 8, tokenStart: 4, tokenEnd: 6 },
  ];
  const frames = [5, 2, 4, 6, 3, 5, 2];
  const result = timingsFromDurations(groups, frames, 27 / 40);
  assert.deepEqual(result, [
    { charStart: 0, charEnd: 3, start: 2 / 40, end: 11 / 40 },
    { charStart: 4, charEnd: 8, start: 11 / 40, end: 22 / 40 },
  ]);
  assert.deepEqual(
    timingsFromDurations(groups, frames, 100),
    result,
    'No proportional fitting to audio duration',
  );
});

await test('Fused words share a real phoneme boundary; BOS under3 frames never creates negative time', () => {
  const groups = [
    { charStart: 0, charEnd: 3, tokenStart: 1, tokenEnd: 3 },
    { charStart: 4, charEnd: 6, tokenStart: 3, tokenEnd: 5 },
  ];
  const result = timingsFromDurations(groups, [2, 2, 4, 3, 5, 2], 18 / 40);
  assert.equal(result[0].start, 0);
  assert.equal(result[0].end, 6 / 40);
  assert.equal(result[1].start, result[0].end);
  assert.equal(result[1].end, 14 / 40);
});

await test('Invalid model counts, wrong tensor length, bad groups, and audio-range mismatch are rejected', () => {
  const groups = [{ charStart: 0, charEnd: 2, tokenStart: 1, tokenEnd: 3 }];
  for (const frames of [
    [3, 1.5, 2, 3],
    [3, -1, 2, 3],
    [3, NaN, 2, 3],
    [3, Infinity, 2, 3],
    [3, 2, 2, 3, 9],
  ]) {
    assert.throws(() => timingsFromDurations(groups, frames, 1), PhonemeAlignmentError);
  }
  assert.throws(() => timingsFromDurations(groups, [3, 2, 2, 3], 0.05), /do not fit/);
  assert.throws(() => timingsFromDurations(groups, [3, 0, 0, 3], 1), /do not fit/);
  assert.throws(
    () => timingsFromDurations([{ ...groups[0], charStart: -1 }], [3, 2, 2, 3], 1),
    /groups are invalid/,
  );
  assert.throws(() => timingsFromDurations([], [3, 2, 3], 1), /invalid audio duration metadata/);
});
