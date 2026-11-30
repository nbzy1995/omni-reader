import assert from 'node:assert/strict';
import test from 'node:test';
import { decoderDurationFrames } from '../lib/reader/browser-durations.ts';

test('decoder frame counts follow ONNX nearest-even Round then Clip(min1), including ties', () => {
  assert.deepEqual(
    decoderDurationFrames(Float32Array.of(0, 0.49, 0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 7.49, 7.51)),
    [1, 1, 1, 2, 2, 4, 4, 6, 7, 8],
  );
  assert.deepEqual(
    decoderDurationFrames([3, 1, 8]),
    [3, 1, 8],
    'BOS/EOS entries must remain in the duration array',
  );
});

test('invalid duration values cannot be converted into plausible highlight times', () => {
  for (const bad of [NaN, Infinity, -Infinity, -0.1, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => decoderDurationFrames([3, bad, 1]), /invalid/);
  assert.throws(() => decoderDurationFrames([]), /count/);
  assert.throws(() => decoderDurationFrames(new Float32Array(513)), /count/);
});
