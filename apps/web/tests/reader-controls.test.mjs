import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createElement, act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { JSDOM } from 'jsdom';
import { AudioBufferTrack } from '../components/audio-buffer-track.tsx';
import { PaneResizeHandle } from '../components/pane-resize-handle.tsx';

test('buffer track distinguishes source coverage, decoded seconds, saved ranges and a pending seek', () => {
  const buffer = {
    sourceStart: 100,
    sourceEnd: 200,
    contiguous: { start: 120, end: 140 },
    cached: [{ start: 160, end: 180 }],
    pendingWord: 140,
    status: 'pending',
  };
  const html = renderToStaticMarkup(
    createElement(AudioBufferTrack, { buffer, word: 120, seconds: 12.75 }),
  );
  const dom = new JSDOM(html);
  const ready = dom.window.document.querySelector('.audio-ready-range');
  const cached = dom.window.document.querySelector('.audio-cached-range');
  assert.equal(ready.style.left, '20%');
  assert.equal(ready.style.width, '20%');
  assert.equal(cached.style.left, '60%');
  assert.equal(cached.style.width, '20%');
  assert.match(
    dom.window.document.querySelector('.audio-buffer-status').textContent,
    /Preparing word 141 · 12\.8s ready/,
  );
  assert.equal(
    dom.window.document.querySelector('[role="status"]').textContent,
    'Preparing word 141',
    'live region must not announce every decreasing buffer tick',
  );
  const longer = new JSDOM(
    renderToStaticMarkup(createElement(AudioBufferTrack, { buffer, word: 120, seconds: 500 })),
  );
  assert.equal(
    longer.window.document.querySelector('.audio-ready-range').style.width,
    ready.style.width,
    'measured seconds do not invent a whole-section duration or percent',
  );
  const pending = new JSDOM(
    renderToStaticMarkup(
      createElement(AudioBufferTrack, {
        buffer: { ...buffer, contiguous: undefined, pendingWord: 150 },
        word: 150,
        seconds: 0,
      }),
    ),
  );
  assert.equal(pending.window.document.querySelector('.audio-ready-range'), null);
  assert.match(
    pending.window.document.querySelector('.audio-buffer-status').textContent,
    /Preparing word 151/,
  );
});

test('cached but undecoded current position is Saved audio, not a fake decoded-ready duration', () => {
  const html = renderToStaticMarkup(
    createElement(AudioBufferTrack, {
      buffer: { sourceStart: 0, sourceEnd: 100, cached: [{ start: 0, end: 60 }], status: 'ready' },
      word: 20,
      seconds: 0,
    }),
  );
  const dom = new JSDOM(html);
  assert.equal(
    dom.window.document.querySelector('.audio-buffer-status').textContent,
    'Saved audio',
  );
  assert.equal(dom.window.document.querySelector('.audio-ready-range'), null);
});

test('an unavailable output never advertises preparation, and a decoded queue does not invent a zero duration', () => {
  const state = {
    sourceStart: 0,
    sourceEnd: 100,
    cached: [],
    contiguous: { start: 20, end: 40 },
    status: 'ready',
  };
  const render = (buffer) =>
    new JSDOM(
      renderToStaticMarkup(createElement(AudioBufferTrack, { buffer, word: 20, seconds: 0 })),
    );
  assert.equal(
    render(state).window.document.querySelector('.audio-buffer-status').textContent,
    'Audio ready',
  );
  const unavailable = render({ ...state, status: 'unavailable', pendingWord: 20 });
  assert.equal(
    unavailable.window.document.querySelector('.audio-buffer-status').textContent,
    'Audio unavailable',
  );
  assert.equal(unavailable.window.document.querySelector('.buffer-pending-dot'), null);
  assert.match(
    unavailable.window.document.querySelector('[role="img"]').getAttribute('aria-label'),
    /Ready words 21 to 40/,
  );
});

test('keyboard pane resize is bounded and consumes resize arrows before playback shortcuts', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.window.document.getElementById('root'));
  let value;
  let playbackShortcut = 0;
  const listener = () => playbackShortcut++;
  dom.window.addEventListener('keydown', listener);
  try {
    await act(async () =>
      root.render(
        createElement(PaneResizeHandle, {
          label: 'Library panel width',
          controls: 'library',
          value: 430,
          min: 220,
          max: 440,
          orientation: 'vertical',
          onChange: (next) => {
            value = next;
          },
        }),
      ),
    );
    const handle = dom.window.document.querySelector('[role="separator"]');
    handle.focus();
    const arrow = new dom.window.KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    handle.dispatchEvent(arrow);
    assert.equal(value, 440);
    assert.equal(arrow.defaultPrevented, true);
    assert.equal(playbackShortcut, 0);
    handle.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
    );
    assert.equal(value, 220);
    assert.equal(handle.getAttribute('aria-orientation'), 'vertical');
    assert.equal(dom.window.document.activeElement, handle);
  } finally {
    await act(async () => root.unmount());
    dom.window.removeEventListener('keydown', listener);
    Object.assign(globalThis, {
      window: previous.window,
      document: previous.document,
      HTMLElement: previous.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: previous.act,
    });
    dom.window.close();
  }
});
