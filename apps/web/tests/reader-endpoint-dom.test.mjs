/** DOM lifecycle/routing evidence only; no native process, browser audio or Mac claim. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, act } from 'react';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';

test('ReaderApp preserves an edited native address through hosted selection and reload, and shows denied-process recovery', async (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost:5176',
  });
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
  const original = {};
  for (const [key, value] of Object.entries(globals)) {
    original[key] = globalThis[key];
    globalThis[key] = value;
  }
  dom.window.HTMLElement.prototype.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    if (String(url).endsWith('alice-excerpt.txt')) return new Response('Ready to read.');
    if (String(url).endsWith('availability.json'))
      return Response.json({ epub: { available: false }, pdf: { available: true } });
    if (String(url) === '/api/voices')
      return Response.json({
        hosted: {
          available: true,
          models: [{ id: 'kokoro', label: 'Hosted Kokoro' }],
          voices: [{ id: 'af_heart', label: 'Heart' }],
        },
      });
    if (String(url).includes('/v1/models/'))
      return Response.json(
        {
          error: {
            code: 'PROCESS_OBSERVATION_UNAVAILABLE',
            message: 'Process observation is unavailable: [Errno 1] Operation not permitted.',
            phase: 'process-control',
            component: 'process-owner',
            diagnostics: 'ps: Operation not permitted',
          },
        },
        { status: 503 },
      );
    return new Response('Unavailable fixture', { status: 404 });
  });
  dom.window.localStorage.setItem(
    'cadence:settings',
    JSON.stringify({
      mode: 'bridge',
      model: 'qwen3-0.6b',
      voice: 'Ryan',
      endpoint: 'http://127.0.0.1:8765',
    }),
  );
  const { default: ReaderApp } = await import('../app/page.tsx');
  const { createRoot } = await import('react-dom/client');
  const container = dom.window.document.getElementById('root');
  let root = createRoot(container);
  const waitFor = async (predicate) => {
    for (let i = 0; i < 50 && !predicate(); i++)
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    assert.ok(predicate(), 'ReaderApp did not reach the expected endpoint state');
  };
  const select = async (value) =>
    act(async () => {
      const element = dom.window.document.getElementById('model-select');
      element.value = value;
      element.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
  const saved = () => JSON.parse(dom.window.localStorage.getItem('cadence:settings'));
  try {
    await act(async () => root.render(createElement(ReaderApp)));
    await waitFor(() => dom.window.document.querySelector('[data-model-status="unavailable"]'));
    assert.equal(dom.window.document.getElementById('endpoint').value, 'http://127.0.0.1:8765');
    assert.match(container.textContent, /normal supported Terminal session/);
    assert.match(container.textContent, /PROCESS_OBSERVATION_UNAVAILABLE/);
    assert.match(container.textContent, /ps: Operation not permitted/);
    assert.equal(dom.window.document.querySelector('[data-model-status="ready"]'), null);
    await act(async () => {
      const input = dom.window.document.getElementById('endpoint');
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(
        input,
        'http://127.0.0.1:9876',
      );
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await waitFor(() => saved().endpoint === 'http://127.0.0.1:9876');
    assert.equal(saved().nativeEndpoint, 'http://127.0.0.1:9876');
    await select('hosted:kokoro');
    assert.equal(saved().endpoint, '/api/voice');
    assert.equal(saved().nativeEndpoint, 'http://127.0.0.1:9876');
    await act(async () => root.unmount());
    root = createRoot(container);
    await act(async () => root.render(createElement(ReaderApp)));
    await waitFor(
      () => dom.window.document.getElementById('model-select')?.value === 'hosted:kokoro',
    );
    await select('bridge:qwen3-0.6b');
    await waitFor(() => dom.window.document.querySelector('[data-model-status="unavailable"]'));
    assert.equal(dom.window.document.getElementById('endpoint').value, 'http://127.0.0.1:9876');
    assert.equal(saved().endpoint, 'http://127.0.0.1:9876');
    assert.ok(calls.some((call) => call.url.startsWith('http://127.0.0.1:9876/v1/models/')));
    assert.ok(
      calls
        .filter((call) => call.url.includes('/v1/models/'))
        .every((call) => call.method === 'GET'),
      'native inspection must never install or download',
    );
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of Object.entries(original)) globalThis[key] = value;
    dom.window.close();
  }
});
