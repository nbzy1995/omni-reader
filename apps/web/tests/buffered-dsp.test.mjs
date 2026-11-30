/** Executes real SoundTouch DSP in 128-frame blocks; no audio-device claim. */
import assert from 'node:assert/strict';
import test from 'node:test';

let Processor;
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = { postMessage() {}, onmessage: null };
  }
};
globalThis.registerProcessor = (_name, value) => {
  Processor = value;
};
await import('@soundtouchjs/audio-worklet/processor');

for (const rate of [1.5, 2]) {
  await test(`real pitch correction at ${rate}× preserves a 220Hz tone and reports actual padding`, () => {
    let padding = 0;
    class Observed extends Processor {
      onProcessComplete(result) {
        padding += result.frameCount - result.toExtract;
        super.onProcessComplete(result);
      }
    }
    const processor = new Observed({ processorOptions: {} });
    const sampleRate = 48000,
      frames = sampleRate * 4;
    const output = new Float32Array(frames);
    const parameters = {
      pitch: new Float32Array([1]),
      pitchSemitones: new Float32Array([0]),
      playbackRate: new Float32Array([rate]),
    };
    for (let offset = 0; offset < frames; offset += 128) {
      const input = new Float32Array(128),
        block = new Float32Array(128);
      for (let i = 0; i < input.length; i++) {
        const time = (offset + i) / sampleRate;
        input[i] = time < 2 ? 0.2 * Math.sin(2 * Math.PI * 220 * rate * time) : 0;
      }
      processor.process([[input]], [[block]], parameters);
      output.set(block, offset);
    }
    let crossings = 0;
    for (let i = sampleRate; i < sampleRate * 1.5; i++)
      if (output[i - 1] <= 0 && output[i] > 0) crossings++;
    assert.ok(
      Math.abs(crossings / 0.5 - 220) <= 2,
      'source playback speed must not transpose pitch',
    );
    const first = output.findIndex((value) => Math.abs(value) > 0.0005);
    assert.ok(first > 0 && padding > 0, 'the processor must report its startup buffering');
    assert.ok(
      Math.abs(first - padding) / sampleRate < 0.005,
      'measured padding follows the real first output within 5ms',
    );
    let last = output.length - 1;
    while (last > 0 && Math.abs(output[last]) <= 0.0005) last--;
    assert.ok(last / sampleRate > 2, 'the render tail must be allowed after the source ends');
    assert.ok(
      last / sampleRate < 2 + padding / sampleRate + 0.08,
      'the 80ms final drain includes the observed processor tail',
    );
    assert.ok(output.every(Number.isFinite), 'DSP output must stay finite');
  });
}
