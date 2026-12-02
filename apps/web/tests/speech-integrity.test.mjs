/** Actual PCM analysis of controlled signals; these are not synthesized speech or speed benchmarks. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspectPcm, assertPcmSpeech } from '../lib/reader/audio-integrity.ts';
import { normalizeKittenText } from '../lib/reader/kitten-normalize.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/speech-integrity.json', import.meta.url), 'utf8'),
);
function signal(text, { missing, nonfinite } = {}) {
  const words = [...text.matchAll(/\S+/gu)];
  const sampleRate = 8000,
    frames = words.length * 2000;
  const data = new Float32Array(frames);
  // Known tonal samples provide signal energy only; no speech claim is made.
  for (let i = 0; i < frames; i++) data[i] = 0.1 * Math.sin((2 * Math.PI * 220 * i) / sampleRate);
  if (missing !== undefined) data.fill(0, missing * 2000, (missing + 1) * 2000);
  if (nonfinite) data[50] = NaN;
  const timings = words.map((word, i) => ({
    start: i / 4,
    end: (i + 1) / 4,
    charStart: word.index,
    charEnd: word.index + word[0].length,
  }));
  return {
    data,
    timings,
    probe: { frames, channels: 1, sampleRate, sample: (frame) => data[frame] },
  };
}

for (const passage of fixture.passages.filter((item) => item.id !== 'punctuation-only')) {
  test(`PCM/timing coverage retains exact source: ${passage.id}`, () => {
    const { probe, timings } = signal(passage.text);
    const measured = inspectPcm(probe, passage.text, timings);
    assertPcmSpeech(measured, passage.text);
    assert.ok(measured.peak > 0.09 && measured.rms > 0.06);
    assert.deepEqual(measured.silentTimings, []);
    assert.deepEqual(
      timings.map((t) => passage.text.slice(t.charStart, t.charEnd)),
      passage.text.match(/\S+/gu),
    );
  });
}

test('normalization keeps a source mapping for every spoken output character across paragraph and currency expansion', () => {
  const text = fixture.passages.find((item) => item.id === 'normalization-offsets').text;
  const normalized = normalizeKittenText(text);
  assert.notEqual(normalized.text, text, 'the test must exercise a real expansion');
  assert.equal(normalized.text.length, normalized.starts.length);
  assert.equal(normalized.text.length, normalized.ends.length);
  for (let i = 0; i < normalized.text.length; i++) {
    assert.ok(normalized.starts[i] >= 0 && normalized.ends[i] <= text.length);
    assert.ok(normalized.ends[i] > normalized.starts[i]);
  }
  assert.ok(normalized.text.includes('twelve'), 'actual frontend number expansion is checked');
});

test('zero-signal lexical interval is distinguished from the empty-queue underflow path', () => {
  const text = fixture.passages[0].text;
  const { probe, timings } = signal(text, { missing: 4 });
  const measured = inspectPcm(probe, text, timings);
  assert.equal(
    measured.duration,
    timings.at(-1).end,
    'audio exists for the entire transport interval',
  );
  assert.ok(measured.peak > 0, 'other source words have signal');
  assert.deepEqual(measured.silentTimings, [timings[4]]);
  assert.throws(() => assertPcmSpeech(measured, text), /no PCM signal for source characters/);
});

test('an all-zero PCM passage, non-finite generation PCM and zero-duration lexical timing cannot be accepted', () => {
  const text = 'A complete sentence.';
  const { data, probe, timings } = signal(text);
  data.fill(0);
  assert.throws(() => assertPcmSpeech(inspectPcm(probe, text, timings), text), /silent PCM/);
  const invalid = signal(text, { nonfinite: true });
  assert.throws(
    () => assertPcmSpeech(inspectPcm(invalid.probe, text, invalid.timings), text),
    /non-finite/,
  );
  const zeroTime = signal(text);
  zeroTime.timings[1].end = zeroTime.timings[1].start;
  assert.throws(
    () => assertPcmSpeech(inspectPcm(zeroTime.probe, text, zeroTime.timings), text),
    /no PCM signal/,
  );
});

test('punctuation-only source is an explicit no-spoken-words result and is not reported as ready speech', () => {
  const text = fixture.passages.find((item) => item.id === 'punctuation-only').text;
  const { probe, timings } = signal(text);
  assert.throws(() => assertPcmSpeech(inspectPcm(probe, text, timings), text), /no spoken words/);
});

test('natural inter-word silence is measured separately and does not become a false omitted-word failure', () => {
  const text = 'First.\n\nSecond.';
  const { data, probe, timings } = signal(text);
  timings[0].end = 0.08;
  timings[1].start = 0.4;
  data.fill(0, 800, 3200);
  const measured = inspectPcm(probe, text, timings);
  assert.equal(measured.quietSpans.length, 1);
  assert.ok(measured.quietSpans[0].end - measured.quietSpans[0].start >= 0.3);
  assertPcmSpeech(measured, text);
});
