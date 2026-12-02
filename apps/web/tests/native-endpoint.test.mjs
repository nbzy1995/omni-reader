import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { transform } from 'esbuild';
import { localSpeechBridge } from '../dev/companion-plugin.ts';
import {
  defaultNativeEndpoint,
  endpointsForMode,
  restoreNativeEndpoint,
} from '../lib/reader/native-endpoint.ts';

test('the serve-only bridge declares its endpoint capability without relying on a port or starting a worker', async () => {
  const plugin = localSpeechBridge();
  assert.equal(plugin.apply, 'serve');
  const config = plugin.config();
  const source = await readFile(
    new URL('../lib/reader/native-endpoint.ts', import.meta.url),
    'utf8',
  );
  const dev = await transform(source, { loader: 'ts', format: 'esm', define: config.define });
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(dev.code).toString('base64')}`
  );
  assert.equal(module.defaultNativeEndpoint(), '/bridge');
  assert.equal(defaultNativeEndpoint(false), 'http://127.0.0.1:8765');
  assert.equal(defaultNativeEndpoint(), 'http://127.0.0.1:8765', 'Node has no bridge capability');
});

test('a fresh native selection uses the available development bridge but leaves browser cache settings unchanged', () => {
  const settings = {
    mode: 'browser',
    endpoint: 'http://127.0.0.1:8765',
    nativeEndpoint: defaultNativeEndpoint(true),
  };
  assert.equal(endpointsForMode(settings, 'bridge').endpoint, '/bridge');
  assert.equal(endpointsForMode(settings, 'browser').endpoint, settings.endpoint);
  assert.deepEqual(settings, {
    mode: 'browser',
    endpoint: 'http://127.0.0.1:8765',
    nativeEndpoint: '/bridge',
  });
});

test('saved native endpoints including standalone, custom, relative and empty values are never migrated', () => {
  for (const endpoint of ['http://127.0.0.1:8765', 'http://127.0.0.1:9876', '/bridge', '']) {
    const restored = restoreNativeEndpoint({ endpoint }, defaultNativeEndpoint(true));
    assert.equal(restored, endpoint);
    assert.equal(
      endpointsForMode({ mode: 'browser', endpoint, nativeEndpoint: restored }, 'bridge').endpoint,
      endpoint,
    );
  }
  assert.equal(restoreNativeEndpoint({}, '/bridge'), '/bridge');
  assert.equal(restoreNativeEndpoint({ endpoint: '/api/voice' }, '/bridge'), '/bridge');
});

test('hosted mode and reload preserve the explicitly selected native endpoint', () => {
  const native = { mode: 'bridge', endpoint: 'http://127.0.0.1:9876', nativeEndpoint: '/bridge' };
  const hosted = { ...native, mode: 'hosted', ...endpointsForMode(native, 'hosted') };
  assert.equal(hosted.endpoint, '/api/voice');
  assert.equal(hosted.nativeEndpoint, native.endpoint);
  const stored = JSON.parse(JSON.stringify(hosted));
  const restored = { ...stored, nativeEndpoint: restoreNativeEndpoint(stored, '/bridge') };
  assert.equal(endpointsForMode(restored, 'bridge').endpoint, native.endpoint);
  const browser = { ...restored, mode: 'browser', ...endpointsForMode(restored, 'browser') };
  assert.equal(endpointsForMode(browser, 'bridge').endpoint, native.endpoint);
});
