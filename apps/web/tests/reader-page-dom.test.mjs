/** DOM interactions use a deterministic layout and no speech runtime; this is not Mac/browser/audio evidence. */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import { createElement, act } from 'react';
import { READER_PREFERENCES_KEY } from '../lib/reader/preferences.ts';
import { ReaderPlayback } from '../lib/reader/playback.ts';

test('reader DOM keeps source anchors and pane controls, separates wheel/seek scopes, and suppresses passage-mode word highlights', async (t) => {
  let playback;
  const load = ReaderPlayback.prototype.load;
  t.mock.method(ReaderPlayback.prototype, 'load', function (...args) {
    playback = this;
    return load.apply(this, args);
  });
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:5173',
  });
  const restore = {};
  const globals = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    indexedDB: new IDBFactory(),
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };
  for (const [key, value] of Object.entries(globals)) {
    restore[key] = globalThis[key];
    globalThis[key] = value;
  }
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    bottom: 420,
    right: 620,
    width: 620,
    height: 420,
    toJSON() {},
  });
  dom.window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  const excerpt = await readFile(
    new URL('../public/samples/alice-excerpt.txt', import.meta.url),
    'utf8',
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('alice-excerpt.txt')) return new Response(excerpt);
    if (String(url).endsWith('availability.json'))
      return Response.json({ epub: { available: false }, pdf: { available: true } });
    if (String(url).endsWith('/api/voices')) return Response.json({ hosted: { available: false } });
    return new Response('Unavailable test resource', { status: 404 });
  };
  dom.window.localStorage.setItem('cadence:settings', JSON.stringify({ mode: 'system' }));
  const { default: ReaderApp } = await import('../app/page.tsx');
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  let root = createRoot(container);
  const button = (name) =>
    Array.from(dom.window.document.querySelectorAll('button')).find(
      (item) => item.getAttribute('aria-label') === name || item.textContent.trim() === name,
    );
  const click = async (element) => {
    assert.ok(element);
    await act(async () => element.click());
  };
  const waitFor = async (predicate) => {
    for (let i = 0; i < 50 && !predicate(); i++)
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    assert.ok(predicate(), 'reader DOM did not reach the expected state');
  };
  try {
    await act(async () => root.render(createElement(ReaderApp)));
    await waitFor(() => dom.window.document.querySelector('[data-testid="reader-page"]'));
    assert.equal(dom.window.document.querySelectorAll('.chapter-title').length, 1);
    await click(button('Next page'));
    const current = () =>
      Number(dom.window.document.querySelector('.current-word')?.getAttribute('data-word'));
    assert.equal(
      dom.window.document.querySelectorAll('.chapter-title').length,
      0,
      'a continuation must not repeat the full title',
    );
    const selected = Number(
      dom.window.document.querySelectorAll('.word')[8].getAttribute('data-word'),
    );
    await click(dom.window.document.querySelector(`[data-word="${selected}"]`));
    assert.equal(current(), selected);
    await click(button('Reading appearance'));
    assert.equal(dom.window.document.activeElement.getAttribute('aria-label'), 'Smaller text');
    await click(button('Larger text'));
    assert.ok(
      dom.window.document.querySelector(`[data-word="${selected}"]`),
      'selected source word remains on the reflowed page',
    );
    assert.equal(current(), selected);
    const font = dom.window.document.getElementById('reading-font');
    await act(async () => {
      font.value = 'palatino';
      font.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    assert.ok(dom.window.document.querySelector(`[data-word="${selected}"]`));
    const beforeShortcut = current();
    await act(async () =>
      font.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.equal(current(), beforeShortcut, 'font controls must not trigger playback seek');
    await act(async () =>
      font.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    assert.equal(
      dom.window.document.activeElement.getAttribute('aria-label'),
      'Reading appearance',
    );
    assert.equal(dom.window.document.querySelector('#typography-popover'), null);

    const paneButton = (name) =>
      Array.from(dom.window.document.querySelectorAll('.pane-heading')).find(
        (item) => item.querySelector('span').textContent === name,
      );
    await click(paneButton('Saved'));
    await click(paneButton('Library'));
    assert.equal(paneButton('Contents').getAttribute('aria-expanded'), 'true');
    assert.equal(paneButton('Saved').getAttribute('aria-expanded'), 'true');
    assert.equal(paneButton('Library').getAttribute('aria-expanded'), 'false');
    const sizeHandle = dom.window.document.querySelector('[aria-label="Contents list height"]');
    await act(async () =>
      sizeHandle.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'ArrowDown',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.equal(dom.window.document.getElementById('book-contents').style.height, '316px');
    assert.equal(current(), selected, 'pane resize must not move playback');

    const surface = dom.window.document.querySelector('.reader-sheet');
    const beforeOutside = dom.window.document
      .querySelector('[data-testid="reader-page"]')
      .getAttribute('data-page-start');
    const outsideWheel = new dom.window.WheelEvent('wheel', {
      deltaX: 120,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => dom.window.document.querySelector('.topbar').dispatchEvent(outsideWheel));
    assert.equal(outsideWheel.defaultPrevented, false);
    assert.equal(
      dom.window.document
        .querySelector('[data-testid="reader-page"]')
        .getAttribute('data-page-start'),
      beforeOutside,
    );
    const range = dom.window.document.createRange();
    range.selectNodeContents(dom.window.document.querySelector('.source-text p'));
    dom.window.getSelection().removeAllRanges();
    dom.window.getSelection().addRange(range);
    assert.equal(
      dom.window.getSelection().isCollapsed,
      false,
      `selection text: ${dom.window.getSelection().toString()}`,
    );
    const selectingWheel = new dom.window.WheelEvent('wheel', {
      deltaX: 120,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => surface.dispatchEvent(selectingWheel));
    assert.equal(
      selectingWheel.defaultPrevented,
      false,
      'horizontal input must not swallow a source selection',
    );
    assert.equal(
      dom.window.document
        .querySelector('[data-testid="reader-page"]')
        .getAttribute('data-page-start'),
      beforeOutside,
    );
    dom.window.getSelection().removeAllRanges();
    const context = new dom.window.MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 100,
      clientY: 100,
    });
    await act(async () => dom.window.document.querySelector('.word').dispatchEvent(context));
    assert.equal(context.defaultPrevented, true);
    assert.ok(button('Play from this word'), 'source right-click playback remains available');
    const wheel = new dom.window.WheelEvent('wheel', {
      deltaX: 120,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => surface.dispatchEvent(wheel));
    assert.equal(wheel.defaultPrevented, true);
    assert.notEqual(
      dom.window.document
        .querySelector('[data-testid="reader-page"]')
        .getAttribute('data-page-start'),
      beforeOutside,
    );
    const beforeSeek = current();
    await act(async () =>
      surface.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    assert.ok(
      current() > beforeSeek,
      'the existing five-second playback seek remains separate from page turns',
    );
    const lastPosition = current();
    const settings = JSON.parse(dom.window.localStorage.getItem(READER_PREFERENCES_KEY));
    assert.equal(settings.fontFamily, 'palatino');
    assert.equal(settings.fontSize, 22);
    assert.equal(settings.contentsHeight, 316);
    assert.deepEqual(settings.collapsed, { library: true, contents: false, saved: false });

    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(createElement(ReaderApp)));
    await waitFor(() => dom.window.document.querySelector('[data-testid="reader-page"]'));
    assert.equal(current(), lastPosition, 'reload keeps source reading position');
    assert.equal(paneButton('Library').getAttribute('aria-expanded'), 'false');
    assert.equal(paneButton('Saved').getAttribute('aria-expanded'), 'true');
    await click(button('Reading appearance'));
    assert.equal(dom.window.document.getElementById('reading-font').value, 'palatino');
    assert.equal(
      dom.window.document.querySelector('output[aria-label="Text size"]').textContent,
      '22 px',
    );
    assert.ok(
      dom.window.document.querySelector('input[type="file"]').accept.includes('.epub'),
      'optional fixture failure cannot disable user EPUB import',
    );
    await act(async () =>
      playback.emit({
        status: 'paused',
        timingGranularity: 'passage',
        timing: 'Passage audio · no word timing',
      }),
    );
    assert.equal(
      dom.window.document.querySelectorAll('.current-word').length,
      0,
      'untimed passage audio never highlights a source word',
    );
    assert.equal(
      dom.window.document.querySelectorAll('.word[aria-current]').length,
      0,
      'no spoken-word accessibility claim',
    );
    assert.match(
      dom.window.document.querySelector('[data-testid="timing-limitation"]').textContent,
      /Passage audio · no word timing/,
    );
    assert.match(
      dom.window.document.querySelector('[data-testid="position-label"]').textContent,
      /Passage starts at word/,
    );
    assert.ok(
      dom.window.document.querySelector('.word[tabindex="0"]'),
      'source selection remains keyboard reachable',
    );
    await act(async () => playback.seek(lastPosition));
    assert.equal(dom.window.document.querySelector('[data-testid="timing-limitation"]'), null);
    assert.equal(
      current(),
      lastPosition,
      'manual source selection restores the exact reading anchor',
    );
    await click(button('Open a book'));
    assert.equal(button('Sample EPUB').disabled, true);
    assert.equal(button('Sample PDF').disabled, false);
    assert.match(button('Sample EPUB').title, /Optional EPUB fixture unavailable/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(restore)) globalThis[key] = value;
    dom.window.close();
  }
});
