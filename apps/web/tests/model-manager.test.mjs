import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeModelManager } from '../lib/reader/model-manager.ts';

const settings = { endpoint: 'http://127.0.0.1:8765', model: 'qwen3-0.6b', voice: 'Ryan' };
const state = (id, phase, extra = {}) => ({
  id,
  state: phase,
  installed: ['installed', 'loading', 'ready'].includes(phase),
  ready: phase === 'ready',
  progress: null,
  error: null,
  ...extra,
});
const defer = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
const drain = () => new Promise((resolve) => setImmediate(resolve));
const job = (model, action, id = `job-${action}`) => ({
  id,
  model,
  action,
  cancellable: action === 'install' || action === 'load',
});

test('native failure preserves exact stage, component and bounded diagnostics for retry', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      state(settings.model, 'error', {
        progress: { phase: 'failed', component: 'aligner' },
        error: {
          code: 'DEPENDENCY_INSTALL_FAILED',
          message: 'No matching distribution.',
          phase: 'dependencies',
          component: 'aligner',
          diagnostics: 'ERROR: fixture wheel',
          environment: { python: '3.12.14' },
        },
      }),
    ),
  );
  const manager = new NativeModelManager(),
    events = [];
  await manager.inspect(settings, (value) => events.push(value));
  const result = events.at(-1);
  assert.equal(result.status, 'error');
  assert.equal(result.phase, 'failed');
  assert.equal(result.failure.phase, 'dependencies');
  assert.equal(result.failure.component, 'aligner');
  assert.equal(result.failure.python, '3.12.14');
  assert.equal(result.failure.diagnostics, 'ERROR: fixture wheel');
  assert.equal(result.indeterminate, true);
  manager.detach();
});

test('HTTP process-control failures retain exact diagnostics and never imply readiness or retry an install on inspection', async (t) => {
  const calls = [];
  let denied = true;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    return denied
      ? Response.json(
          {
            error: {
              code: 'PROCESS_OBSERVATION_UNAVAILABLE',
              message: 'Process observation is unavailable: [Errno 1] Operation not permitted.',
              phase: 'process-control',
              component: 'process-owner',
              diagnostics: 'ps exited with EPERM',
            },
          },
          { status: 503 },
        )
      : Response.json(state(settings.model, 'not-installed'));
  });
  const manager = new NativeModelManager(),
    events = [];
  await manager.inspect({ ...settings, endpoint: '/bridge' }, (value) => events.push(value));
  const result = events.at(-1);
  assert.equal(result.status, 'unavailable');
  assert.equal(
    result.error,
    'Process observation is unavailable: [Errno 1] Operation not permitted.',
  );
  assert.deepEqual(result.failure, {
    code: 'PROCESS_OBSERVATION_UNAVAILABLE',
    phase: 'process-control',
    component: 'process-owner',
    diagnostics: 'ps exited with EPERM',
    python: undefined,
  });
  assert.equal(result.retryAction, undefined);
  denied = false;
  await manager.act('retry');
  assert.equal(events.at(-1).status, 'not-installed');
  assert.equal(events.at(-1).failure, undefined);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.method === 'GET' && call.url.startsWith('/bridge/')));
  manager.detach();
});

test('native recovery attempt count is retained without claiming a buffering or duration percent', async (t) => {
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++polls === 1
        ? state(settings.model, 'loading', {
            progress: { phase: 'alignment', component: 'aligner', attempt: 2, maxAttempts: 3 },
          })
        : state(settings.model, 'ready'),
    ),
  );
  const manager = new NativeModelManager(),
    events = [];
  await manager.inspect(settings, (value) => events.push(value));
  const retry = events.find((item) => item.alignmentRetry);
  assert.deepEqual(retry.alignmentRetry, { attempt: 2, maxAttempts: 3 });
  assert.equal(retry.indeterminate, true);
  manager.detach();
});

test('Retry after a runtime architecture or verifier asset failure repairs Install instead of looping Load', async (t) => {
  for (const code of ['RUNTIME_PYTHON_UNSUPPORTED', 'VERIFIER_UNAVAILABLE']) {
    const calls = [];
    const request = t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      if (init.method === 'POST') calls.push(url);
      return Response.json(
        url.endsWith('/install')
          ? state(settings.model, 'ready')
          : state(settings.model, 'error', {
              installed: true,
              error: {
                code,
                message: 'Fixture requires reinstall.',
                phase: 'alignment',
                component: 'verifier',
              },
              capabilities: { install: true, load: true },
            }),
      );
    });
    const manager = new NativeModelManager(),
      events = [];
    await manager.inspect(settings, (value) => events.push(value));
    await manager.act('load');
    assert.equal(events.at(-1).retryAction, 'install');
    await manager.act('retry');
    assert.ok(calls.at(-1).endsWith('/install'));
    assert.equal(events.at(-1).status, 'ready');
    manager.detach();
    request.mock.restore();
  }
});

test('native Install polls real progress and becomes Ready only after runtime readiness', async (t) => {
  const calls = [],
    events = [];
  let installed = false,
    polls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url.endsWith('/install')) {
      installed = true;
      return Response.json(
        state(settings.model, 'installing', {
          progress: { completed: 25, total: 100, unit: 'bytes' },
        }),
        { status: 202 },
      );
    }
    if (!installed) return Response.json(state(settings.model, 'not-installed'));
    return Response.json(
      ++polls === 1 ? state(settings.model, 'loading') : state(settings.model, 'ready'),
    );
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, (value) => events.push(value));
  await manager.act('install');
  assert.equal(events.at(-1).status, 'ready');
  assert.ok(events.some((item) => item.status === 'installing' && item.progress === 25));
  assert.ok(events.some((item) => item.status === 'loading'));
  assert.equal(calls.filter((item) => item.method === 'POST').length, 1);
  assert.deepEqual(JSON.parse(calls.find((item) => item.method === 'POST').body), {
    voice: 'Ryan',
  });
  assert.ok(calls.every((item) => item.url.includes('/v1/models/qwen3-0.6b')));
  manager.detach();
});

test('package-only readiness, wrong model responses and unavailable runtimes never become Ready', async (t) => {
  const manager = new NativeModelManager(),
    events = [];
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(state(settings.model, 'ready', { ready: false })),
  );
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).status, 'unavailable');
  assert.match(events.at(-1).error, /not finished loading/);
  request.mock.mockImplementation(async () => Response.json(state('qwen3-1.7b', 'ready')));
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).status, 'unavailable');
  assert.match(events.at(-1).error, /invalid model state/);
  request.mock.mockImplementation(async () => {
    throw new TypeError('Failed to fetch');
  });
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).status, 'unavailable');
  assert.equal(events.at(-1).error, 'Local runtime is not connected.');
  assert.ok(!events.some((item) => item.status === 'ready'));
  manager.detach();
});

test('switching during Install waits for its acknowledgement, cancels that job, then inspects the next selection', async (t) => {
  const gate = defer(),
    calls = [],
    oldEvents = [],
    nextEvents = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url.endsWith('/install')) return gate.promise;
    const id = url.includes('qwen3-1.7b') ? 'qwen3-1.7b' : settings.model;
    return Response.json(state(id, 'not-installed'));
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, (value) => oldEvents.push(value));
  const installation = manager.act('install');
  await drain();
  assert.ok(calls.some((item) => item.url.endsWith('/install')));
  const before = oldEvents.length;
  manager.detach(true);
  const inspecting = manager.inspect({ ...settings, model: 'qwen3-1.7b' }, (value) =>
    nextEvents.push(value),
  );
  await drain();
  assert.equal(
    calls.some((item) => item.url.includes('qwen3-1.7b')),
    false,
    'replacement inspection waits for owned cleanup',
  );
  gate.resolve(
    Response.json(
      state(settings.model, 'installing', {
        activeJob: job(settings.model, 'install', 'owned-install'),
      }),
    ),
  );
  await Promise.all([installation, inspecting]);
  assert.equal(oldEvents.length, before, 'stale responses never update the old observer');
  const cancel = calls.find((item) => item.url.endsWith('/qwen3-0.6b/cancel'));
  assert.deepEqual(JSON.parse(cancel.body), { voice: 'Ryan', jobId: 'owned-install' });
  assert.ok(
    !calls.some((item) => item.url.includes('qwen3-1.7b/install')),
    'switching never silently installs the next model',
  );
  assert.equal(nextEvents.at(-1).model, 'qwen3-1.7b');
  assert.equal(nextEvents.at(-1).status, 'not-installed');
  manager.detach();
});

test('Load, Unload and Remove preserve the selected model and call the matching action', async (t) => {
  const actions = [],
    events = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const action = init.method === 'POST' ? url.split('/').at(-1) : undefined;
    if (action) actions.push(action);
    return Response.json(
      state(
        settings.model,
        action === 'load' ? 'ready' : action === 'remove' ? 'not-installed' : 'installed',
      ),
    );
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, (value) => events.push(value));
  await manager.act('load');
  assert.equal(events.at(-1).status, 'ready');
  await manager.act('unload');
  assert.equal(events.at(-1).status, 'installed');
  await manager.act('remove');
  assert.equal(events.at(-1).status, 'not-installed');
  assert.deepEqual(actions, ['load', 'unload', 'remove']);
  assert.ok(events.every((item) => item.model === settings.model));
  manager.detach();
});

test('legacy native bridge and unknown IDs have explicit unavailable states', async (t) => {
  const events = [],
    manager = new NativeModelManager();
  const request = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ detail: 'Not Found' }, { status: 404 }),
  );
  await manager.inspect(settings, (value) => events.push(value));
  assert.match(events.at(-1).error, /Update the local runtime/);
  const before = request.mock.callCount();
  await manager.inspect({ ...settings, model: '../../other' }, (value) => events.push(value));
  assert.equal(request.mock.callCount(), before);
  assert.equal(events.at(-1).status, 'unavailable');
  manager.detach();
});

test('Retry repeats a failed Remove or Unload instead of loading the model', async (t) => {
  for (const requested of ['remove', 'unload']) {
    const calls = [],
      events = [];
    let attempts = 0;
    t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const action = init.method === 'POST' ? url.split('/').at(-1) : undefined;
      if (action) calls.push(action);
      if (action === requested && ++attempts === 1)
        return Response.json(
          { detail: 'The runtime is busy.', error: { code: 'MODEL_BUSY' } },
          { status: 409 },
        );
      return Response.json(
        state(
          settings.model,
          action === 'remove' ? 'not-installed' : action === 'unload' ? 'installed' : 'ready',
          { capabilities: { remove: true, unload: true, load: true } },
        ),
      );
    });
    const manager = new NativeModelManager();
    await manager.inspect(settings, (value) => events.push(value));
    const pending = manager.act(requested);
    assert.equal(
      events.at(-1).status,
      'loading',
      'cleanup immediately removes stale Ready feedback',
    );
    assert.equal(events.at(-1).action, requested);
    await pending;
    assert.equal(events.at(-1).retryAction, requested);
    await manager.act('retry');
    assert.deepEqual(calls, [requested, requested]);
    assert.ok(events.every((event) => event.model === settings.model));
    manager.detach();
    t.mock.restoreAll();
  }
});

test('rapid reselection waits for the old Unload and cannot publish stale Ready', async (t) => {
  const gate = defer(),
    calls = [],
    latest = [];
  let server = 'ready';
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (url.endsWith('/unload')) {
      await gate.promise;
      server = 'installed';
    }
    return Response.json(state(settings.model, server));
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, () => {});
  manager.detach(true);
  const current = manager.inspect(settings, (value) => latest.push(value));
  await drain();
  assert.deepEqual(
    latest.map((value) => value.status),
    ['checking'],
  );
  assert.equal(
    calls.filter((call) => !call.method).length,
    1,
    'no GET can race ahead of the pending cleanup',
  );
  gate.resolve();
  await current;
  assert.equal(server, 'installed');
  assert.equal(latest.at(-1).status, 'installed');
  assert.equal(
    latest.some((value) => value.status === 'ready'),
    false,
  );
  manager.detach();
});

test('a stale owned job ID never cancels a newer same-model job', async (t) => {
  const calls = [],
    next = [];
  let initial = true;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, body: init.body });
    if (url.endsWith('/cancel'))
      return Response.json(
        { detail: 'That job ended.', error: { code: 'STALE_JOB' } },
        { status: 409 },
      );
    if (initial) {
      initial = false;
      return Response.json(
        state(settings.model, 'loading', { activeJob: job(settings.model, 'load', 'old-job') }),
      );
    }
    return Response.json(state(settings.model, 'installed'));
  });
  const manager = new NativeModelManager();
  const observing = manager.inspect(settings, () => {});
  await drain();
  manager.detach(true);
  await manager.inspect(settings, (value) => next.push(value));
  await observing;
  const cancels = calls.filter((call) => call.url.endsWith('/cancel'));
  assert.equal(cancels.length, 1);
  assert.equal(JSON.parse(cancels[0].body).jobId, 'old-job');
  assert.equal(
    calls.some((call) => call.url.endsWith('/unload')),
    false,
    'a different job is not treated as the old resident',
  );
  assert.equal(next.at(-1).status, 'installed');
  manager.detach();
});

test('GET-only refresh detects disconnection without repeating a failed lifecycle action', async (t) => {
  const calls = [],
    events = [];
  let disconnected = false;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push(init.method || 'GET');
    if (disconnected) throw new TypeError('Failed to fetch');
    if (url.endsWith('/remove'))
      return Response.json({ detail: 'Busy', error: { code: 'MODEL_BUSY' } }, { status: 409 });
    return Response.json(state(settings.model, 'ready'));
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, (value) => events.push(value));
  await manager.act('remove');
  assert.equal(events.at(-1).retryAction, 'remove');
  disconnected = true;
  await manager.refresh();
  assert.deepEqual(calls, ['GET', 'POST', 'GET']);
  assert.equal(events.at(-1).status, 'unavailable');
  assert.equal(events.at(-1).error, 'Local runtime is not connected.');
  manager.detach();
});

test('native voices retain the runtime catalog and reject invalid catalog entries', async (t) => {
  const events = [];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      state('kokoro', 'ready', {
        voices: ['af_heart', 'am_fenrir', null, 42, ''],
        voice: 'am_fenrir',
        precision: 'fp32',
      }),
    ),
  );
  const manager = new NativeModelManager();
  await manager.inspect({ ...settings, model: 'kokoro', voice: 'am_fenrir' }, (value) =>
    events.push(value),
  );
  assert.deepEqual(events.at(-1).voices, ['af_heart', 'am_fenrir']);
  assert.equal(events.at(-1).voice, 'am_fenrir');
  assert.equal(events.at(-1).precision, 'fp32');
  manager.detach();
});

test('replacement inspection waits for cancellation cleanup, not just the Cancel acknowledgement', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [],
    events = [];
  let cancelling = false,
    polls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, body: init.body });
    if (url.includes('qwen3-1.7b')) return Response.json(state('qwen3-1.7b', 'not-installed'));
    if (url.endsWith('/cancel')) cancelling = true;
    if (cancelling && !url.endsWith('/cancel') && ++polls === 2)
      return Response.json(state(settings.model, 'installed'));
    return Response.json(
      state(settings.model, 'loading', { activeJob: job(settings.model, 'load', 'finishing-job') }),
    );
  });
  const manager = new NativeModelManager();
  const old = manager.inspect(settings, () => {});
  await drain();
  manager.detach(true);
  const current = manager.inspect({ ...settings, model: 'qwen3-1.7b' }, (value) =>
    events.push(value),
  );
  await drain();
  assert.ok(calls.some((call) => call.url.endsWith('/cancel')));
  assert.equal(
    calls.some((call) => call.url.includes('qwen3-1.7b')),
    false,
  );
  t.mock.timers.tick(750);
  await drain();
  assert.equal(
    calls.some((call) => call.url.includes('qwen3-1.7b')),
    false,
    'a still-running cleanup must retain the barrier',
  );
  t.mock.timers.tick(750);
  await drain();
  await Promise.all([old, current]);
  assert.equal(events.at(-1).model, 'qwen3-1.7b');
  assert.equal(events.at(-1).status, 'not-installed');
  manager.detach();
});

test('failed cleanup is reconciled on Retry instead of admitting stale Ready or loading a model', async (t) => {
  const calls = [],
    events = [];
  let attempts = 0,
    server = 'ready';
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (url.endsWith('/unload')) {
      if (++attempts === 1) throw new TypeError('Disconnected');
      server = 'installed';
    }
    return Response.json(state(settings.model, server));
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, () => {});
  manager.detach(true);
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).status, 'unavailable');
  await manager.act('retry');
  assert.equal(events.at(-1).status, 'installed');
  assert.equal(attempts, 2);
  assert.equal(
    calls.some((call) => call.url.endsWith('/load')),
    false,
  );
  manager.detach();
});

test('a delayed old runtime cleanup cannot block or unload an explicitly selected different address', async (t) => {
  const gate = defer(),
    calls = [],
    events = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (url.endsWith('/unload')) {
      await gate.promise;
      return Response.json(state(settings.model, 'installed'));
    }
    return Response.json(state(settings.model, 'ready'));
  });
  const manager = new NativeModelManager();
  await manager.inspect(settings, () => {});
  manager.detach(true);
  await manager.inspect({ ...settings, endpoint: 'http://127.0.0.1:9876' }, (value) =>
    events.push(value),
  );
  assert.equal(events.at(-1).status, 'ready');
  assert.ok(calls.some((call) => call.url.startsWith('http://127.0.0.1:9876/')));
  gate.resolve();
  await drain();
  assert.equal(
    calls.some(
      (call) => call.url.startsWith('http://127.0.0.1:9876/') && call.url.endsWith('/unload'),
    ),
    false,
  );
  assert.equal(events.at(-1).status, 'ready');
  manager.detach();
});

test('native readiness preserves the actual warmup timing mode without carrying it across unload', async (t) => {
  let phase = 'ready';
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(state(settings.model, phase, { warmupTiming: 'verified-passage' })),
  );
  const manager = new NativeModelManager(),
    events = [];
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).warmupTiming, 'verified-passage');
  phase = 'installed';
  await manager.inspect(settings, (value) => events.push(value));
  assert.equal(events.at(-1).warmupTiming, undefined);
  manager.detach();
});
