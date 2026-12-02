import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelControls } from '../components/model-controls.tsx';

function controls(model, status, extra = {}) {
  const html = renderToStaticMarkup(
    createElement(ModelControls, {
      state: { model, status, progress: 37, ...extra },
      location: 'This device',
      onAction() {},
    }),
  );
  return {
    html,
    buttons: [...html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map((match) =>
      match[1].replace(/<[^>]+>/g, ''),
    ),
  };
}

test('Kokoro and Qwen use identical installation controls for every shared lifecycle state', () => {
  const expected = {
    'not-installed': ['Install'],
    installing: ['Cancel'],
    loading: ['Cancel'],
    installed: ['Load', 'Remove'],
    ready: ['Unload', 'Remove'],
    error: ['Retry'],
  };
  for (const [status, labels] of Object.entries(expected)) {
    const kokoro = controls('kokoro-q8', status),
      qwen = controls('qwen3-0.6b', status);
    assert.deepEqual(kokoro.buttons, labels, status);
    assert.deepEqual(qwen.buttons, labels, status);
  }
});

test('unavailable runtime is separate from installation and has no pretend Install button', () => {
  const view = controls('qwen3-1.7b', 'unavailable', { error: 'Local runtime is not connected.' });
  assert.deepEqual(view.buttons, ['Retry']);
  assert.match(view.html, /Runtime unavailable/);
  assert.match(view.html, /Local runtime is not connected/);
});

test('unknown download totals stay indeterminate and installed files remain distinct from Ready', () => {
  const installing = controls('qwen3-0.6b', 'installing', { indeterminate: true });
  assert.match(installing.html, /Installing…/);
  assert.doesNotMatch(installing.html, /37%/);
  assert.match(controls('kokoro-q8', 'installed').html, /Installed/);
  assert.doesNotMatch(controls('kokoro-q8', 'installed').html, />Ready</);
});

test('native stages show their real work and file count without an overall install percentage', () => {
  const downloading = controls('qwen3-0.6b', 'installing', {
    phase: 'downloading',
    component: 'aligner',
    counts: { completed: 4, total: 8, unit: 'files' },
    progress: 50,
  });
  assert.match(downloading.html, /Downloading · alignment · 4\/8 files/);
  assert.doesNotMatch(downloading.html, /Installing · 50%/);
  const alignment = controls('qwen3-0.6b', 'installing', {
    phase: 'alignment',
    indeterminate: true,
  });
  assert.match(alignment.html, /Checking word timing/);
  assert.doesNotMatch(alignment.html, /value="37"/);
});

test('install failure details expose stage, interpreter and dependency error without claiming Ready', () => {
  const view = controls('qwen3-0.6b', 'error', {
    error: 'Dependency installation failed.',
    failure: {
      phase: 'dependencies',
      component: 'tts',
      code: 'DEPENDENCY_INSTALL_FAILED',
      python: '3.12.14',
      diagnostics: 'ERROR: no matching wheel <fixture>',
    },
  });
  assert.match(view.html, /<details/);
  assert.match(view.html, /Python 3.12.14/);
  assert.match(view.html, /ERROR: no matching wheel &lt;fixture&gt;/);
  assert.doesNotMatch(view.html, />Ready</);
  assert.deepEqual(view.buttons, ['Retry']);
});

test('denied process observation gives an actionable local-session remedy while retaining the failure and unavailable state', () => {
  const view = controls('qwen3-0.6b', 'unavailable', {
    error: 'Process observation is unavailable: [Errno 1] Operation not permitted.',
    failure: {
      code: 'PROCESS_OBSERVATION_UNAVAILABLE',
      phase: 'process-control',
      component: 'process-owner',
      diagnostics: 'ps exited with EPERM',
    },
  });
  assert.match(view.html, /Run the local companion in a normal supported Terminal session/);
  assert.match(view.html, /Process observation is required for safe cleanup/);
  assert.match(view.html, /PROCESS_OBSERVATION_UNAVAILABLE/);
  assert.match(view.html, /ps exited with EPERM/);
  assert.match(view.html, /role="alert"/);
  assert.deepEqual(view.buttons, ['Retry']);
  assert.doesNotMatch(view.html, />Ready</);
  assert.doesNotMatch(
    controls('qwen3-0.6b', 'error', {
      error: 'Invalid interval.',
      failure: { code: 'ALIGNMENT_INVALID_INTERVAL' },
    }).html,
    /normal supported Terminal session/,
  );
});

test('bounded alignment retry and independent speech verification have distinct honest labels', () => {
  const retry = controls('qwen3-0.6b', 'loading', {
    phase: 'alignment',
    component: 'aligner',
    indeterminate: true,
    alignmentRetry: { attempt: 2, maxAttempts: 3 },
  });
  assert.match(retry.html, /Alignment retry 2\/3/);
  assert.doesNotMatch(retry.html, /value="37"/);
  const verification = controls('qwen3-0.6b', 'loading', {
    phase: 'alignment',
    component: 'verifier',
    indeterminate: true,
  });
  assert.match(verification.html, /Checking speech/);
  assert.doesNotMatch(verification.html, />Ready</);
});

function buttonActions(state) {
  const actions = [];
  const tree = ModelControls({
    state,
    location: 'This device',
    onAction: (action) => actions.push(action),
  });
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'button' && !node.props.disabled) node.props.onClick();
    else for (const child of [node.props?.children].flat(Infinity)) visit(child);
  }
  visit(tree);
  return actions;
}

test('failed cleanup Retry preserves the requested action instead of loading a model', () => {
  for (const retryAction of ['remove', 'unload']) {
    const actions = buttonActions({
      model: 'kokoro',
      status: 'error',
      installed: true,
      progress: 0,
      retryAction,
      capabilities: { remove: true, unload: true, load: true },
    });
    assert.equal(actions[0], 'retry');
    assert.equal(actions.includes('load'), false);
    if (retryAction === 'remove') assert.deepEqual(actions, ['retry']);
  }
});

test('failed or canceled partial installations expose Remove when the runtime permits it', () => {
  for (const status of ['error', 'not-installed', 'unavailable']) {
    const state = {
      model: 'qwen3-0.6b',
      status,
      installed: false,
      progress: 0,
      capabilities: { install: true, remove: true },
    };
    assert.ok(buttonActions(state).includes('remove'), status);
    assert.ok(controls(state.model, status, state).buttons.includes('Remove'), status);
  }
  assert.equal(
    buttonActions({
      model: 'qwen3-0.6b',
      status: 'error',
      installed: false,
      progress: 0,
      capabilities: { install: true, remove: false },
    }).includes('remove'),
    false,
  );
});

test('cleanup progress describes Unload/Remove and never offers cancellation when disallowed', () => {
  for (const [action, expected] of [
    ['unload', 'Unloading…'],
    ['remove', 'Removing…'],
  ]) {
    const view = controls('kokoro', 'loading', { action, capabilities: { cancel: false } });
    assert.ok(view.html.includes(expected));
    assert.match(view.html, /<button[^>]*disabled/);
    assert.deepEqual(
      buttonActions({
        model: 'kokoro',
        status: 'loading',
        action,
        progress: 0,
        capabilities: { cancel: false },
      }),
      [],
    );
  }
});

test('verified warmup readiness discloses its lack of word timing without claiming future passage alignment', () => {
  const view = controls('qwen3-0.6b', 'ready', { warmupTiming: 'verified-passage' });
  assert.match(view.html, /Ready.*warmup has no word timing/);
  assert.deepEqual(view.buttons, ['Unload', 'Remove']);
  assert.doesNotMatch(
    controls('qwen3-0.6b', 'ready', { warmupTiming: 'forced-alignment' }).html,
    /no word timing/,
  );
});
