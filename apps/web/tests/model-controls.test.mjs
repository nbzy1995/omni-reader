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
