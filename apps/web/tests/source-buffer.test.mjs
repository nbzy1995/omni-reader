import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceBufferState } from '../lib/reader/source-buffer.ts';

test('decoded contiguous source stays separate from disjoint saved ranges and never bridges a hole', () => {
  const state = sourceBufferState({
    bounds: { start: 10, end: 110 },
    word: 25,
    decoded: [
      { start: 20, end: 30 },
      { start: 30, end: 40 },
      { start: 50, end: 60 },
    ],
    saved: [
      { start: 0, end: 40 },
      { start: 80, end: 120 },
    ],
  });
  assert.deepEqual(state.contiguous, { start: 25, end: 40 });
  assert.deepEqual(state.cached, [
    { start: 10, end: 25 },
    { start: 80, end: 110 },
  ]);
  assert.equal(state.status, 'ready');
  assert.equal(state.sourceStart, 10);
  assert.equal(state.sourceEnd, 110);
  assert.equal('duration' in state, false, 'source coverage must not fabricate an audio duration');
});

test('uncached seek remains pending at the requested word while other ranges are cached', () => {
  const state = sourceBufferState({
    bounds: { start: 0, end: 100 },
    word: 42,
    pendingWord: 42,
    decoded: [],
    saved: [
      { start: 0, end: 25 },
      { start: 70, end: 100 },
    ],
  });
  assert.equal(state.status, 'pending');
  assert.equal(state.pendingWord, 42);
  assert.equal(state.contiguous, undefined);
  assert.deepEqual(state.cached, [
    { start: 0, end: 25 },
    { start: 70, end: 100 },
  ]);
});
