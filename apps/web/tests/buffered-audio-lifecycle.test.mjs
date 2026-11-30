import test from 'node:test';
import assert from 'node:assert/strict';
import { BufferedAudio } from '../lib/reader/buffered-audio.ts';

test('non-1x playback creates no pitch DSP during generation wait, then schedules real PCM contiguously', async () => {
  let stages = 0,
    released = 0;
  const started = [];
  const context = {
    currentTime: 0,
    sampleRate: 48000,
    state: 'suspended',
    destination: {},
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    async resume() {
      this.state = 'running';
    },
    async suspend() {
      this.state = 'suspended';
    },
    async close() {
      this.state = 'closed';
    },
    createBufferSource() {
      return {
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        stop() {},
        start(when, offset) {
          this.when = when;
          this.end = when + (this.buffer.duration - offset) / this.playbackRate.value;
          started.push(this);
        },
      };
    },
  };
  const audio = new BufferedAudio(() => {}, {
    createContext: () => context,
    createPitchStage: async () => () => {
      stages++;
      return {
        node: { connect() {}, disconnect() {} },
        dispose() {
          released++;
        },
      };
    },
  });
  await audio.setRate(2);
  await audio.resume();
  context.currentTime = 12;
  assert.equal(stages, 0, 'a pending model request must not spend CPU processing silent samples');
  const buffer = {
    duration: 2,
    sampleRate: 24000,
    getChannelData: () => new Float32Array(48000).fill(0.1),
  };
  audio.append(1, buffer);
  audio.append(2, buffer);
  assert.equal(stages, 1);
  assert.equal(started[0].playbackRate.value, 2);
  assert.equal(started[1].when, started[0].end);
  audio.dispose();
  assert.equal(released, 1);
  assert.equal(context.state, 'closed');
});

test('initial reserve uses measured PCM onset, survives a rate change, and is removed by seek/clear', async () => {
  const started = [];
  const context = {
    currentTime: 0,
    sampleRate: 8000,
    state: 'suspended',
    destination: {},
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
    async resume() {
      this.state = 'running';
    },
    async suspend() {
      this.state = 'suspended';
    },
    async close() {
      this.state = 'closed';
    },
    createBufferSource() {
      return {
        playbackRate: { value: 1 },
        connect() {},
        disconnect() {},
        stop() {
          this.stopped = true;
        },
        start(when, offset) {
          this.when = when;
          this.offset = offset;
          this.end = when + (this.buffer.duration - offset) / this.playbackRate.value;
          started.push(this);
        },
      };
    },
  };
  const data = new Float32Array(8000);
  data.fill(0.1, 1600); // Actual 0.2 s onset in PCM.
  const buffer = { duration: 1, sampleRate: 8000, getChannelData: () => data };
  const audio = new BufferedAudio(() => {}, {
    createContext: () => context,
    scheduleLead: 0.01,
    createPitchStage: async () => () => ({ node: { connect() {}, disconnect() {} }, dispose() {} }),
  });
  await audio.resume();
  audio.append(1, buffer, 0, { reserveSeconds: 0.75, maxAudibleDelaySeconds: 0.5 });
  audio.append(2, buffer);
  assert.ok(
    Math.abs(started[0].when + 0.2 - 0.5) < 1e-9,
    'the reserve shrinks to keep actual first PCM onset within the deadline',
  );
  assert.equal(started[1].when, started[0].end);
  context.currentTime = 0.1;
  await audio.setRate(2);
  assert.equal(
    started.at(-2).offset,
    0,
    'changing speed before first speech cannot skip its opening samples',
  );
  assert.ok(
    Math.abs(started.at(-2).when - 0.3) < 1e-9,
    'an in-progress initial reserve is not discarded by rate rescheduling',
  );
  assert.equal(started.at(-1).when, started.at(-2).end);
  audio.pause();
  audio.clear();
  await audio.resume();
  audio.append(3, buffer);
  assert.ok(
    Math.abs(started.at(-1).when - 0.11) < 1e-9,
    'a seek starts its new queue without inheriting the old deadline',
  );
  assert.ok(started.slice(0, -1).every((node) => node.stopped));
  audio.dispose();
});
