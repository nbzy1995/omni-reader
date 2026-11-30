import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KittenEngine,
  kittenWordTimings,
  validateKittenPhrase,
} from '../lib/reader/kitten-engine.ts';

const groups = [
  { charStart: 0, charEnd: 3, tokenStart: 1, tokenEnd: 3 },
  { charStart: 4, charEnd: 5, tokenStart: 3, tokenEnd: 4 },
];
const frames = BigInt64Array.from([4, 2, 3, 1, 5, 4], BigInt);
const phrase = () => ({
  ids: BigInt64Array.from([0, 2, 3, 4, 10, 0], BigInt),
  groups: groups.map((x) => ({ ...x })),
});
const vocab = { a: 2, b: 3, c: 4 };

test('Kitten uses actual decoder frame boundaries, including its own BOS frames', () => {
  const timings = kittenWordTimings(groups, frames, 19 * 600);
  assert.deepEqual(timings, [
    { charStart: 0, charEnd: 3, start: 0.1, end: 0.225 },
    { charStart: 4, charEnd: 5, start: 0.225, end: 0.25 },
  ]);
  const continuation = kittenWordTimings(groups, frames, 19 * 600, 3 * 600, 3 * 600);
  assert.deepEqual(continuation, [
    { charStart: 0, charEnd: 3, start: 0.025, end: 0.15 },
    { charStart: 4, charEnd: 5, start: 0.15, end: 0.175 },
  ]);
});

test('Kitten refuses waveform/frame mismatches instead of stretching word times', () => {
  assert.throws(() => kittenWordTimings(groups, frames, 19 * 600 + 1), /do not match/);
  assert.throws(() => kittenWordTimings(groups, [4, 2.2, 3, 1, 5, 4], 19 * 600), /frame counts/);
  assert.throws(() => kittenWordTimings(groups, [4, 0, 3, 1, 5, 6], 19 * 600), /frame counts/);
  assert.throws(
    () => kittenWordTimings([{ ...groups[0], tokenEnd: 99 }], frames, 19 * 600),
    /invalid model tokens/,
  );
});

test('Kitten validates source spans and refuses silently unread words', () => {
  validateKittenPhrase('abc d', phrase(), vocab);
  assert.throws(() => validateKittenPhrase('abc de', phrase(), vocab), /source word has no/);
  const backwards = phrase();
  backwards.groups[1].charStart = 2;
  assert.throws(() => validateKittenPhrase('abc d', backwards, vocab), /spans are invalid/);
  const fractional = phrase();
  fractional.groups[0].charStart = 0.5;
  assert.throws(() => validateKittenPhrase('abc d', fractional, vocab), /spans are invalid/);
  const missing = phrase();
  missing.ids[2] = BigInt(99);
  assert.throws(() => validateKittenPhrase('abc d', missing, vocab), /unknown phoneme/);
});

test('Kitten overlength errors carry the live queue split-retry marker without truncating input', () => {
  const large = {
    ids: BigInt64Array.from([0, ...Array(351).fill(2), 10, 0], BigInt),
    groups: [{ charStart: 0, charEnd: 1, tokenStart: 1, tokenEnd: 352 }],
  };
  assert.throws(
    () => validateKittenPhrase('a', large, vocab),
    /PHONEME_LIMIT.*350.*No text was truncated/,
  );
  assert.equal(large.ids.length, 354);
});

test('Kitten voice lifetime rejects incomplete packs and releases references on dispose', async () => {
  const engine = new KittenEngine();
  assert.throws(() => engine.setVoice(new ArrayBuffer(4)), /incomplete/);
  const pack = new Float32Array(510 * 256);
  pack[4] = NaN;
  assert.throws(() => engine.setVoice(pack.buffer), /invalid/);
  engine.setVoice(new Float32Array(510 * 256).buffer);
  await engine.dispose();
  await assert.rejects(engine.generate('Hello.'), /Load the Kitten voice model/);
});
