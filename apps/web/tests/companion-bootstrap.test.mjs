/** Read-only development bootstrap boundary; no real model or native-Mac claim. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveCompanionPython } from '../dev/companion-plugin.ts';

test('development bridge preserves the launcher-selected arm64 command and explicit spaced override', async () => {
  const python = '/Applications/Omni Reader/.venv/bin/python';
  const env = { CADENCE_PYTHON: '/native Python/bin/python3.12', PATH: '/bin' };
  const calls = [];
  const selected = await resolveCompanionPython(
    '/Applications/Omni Reader',
    env,
    async (...args) => {
      calls.push(args);
      return {
        stdout: JSON.stringify({
          command: ['/usr/bin/arch', '-arm64', python],
          python,
          interpreter: { valid: true },
        }),
        stderr: '',
      };
    },
  );
  assert.deepEqual(selected.command, ['/usr/bin/arch', '-arm64', python]);
  assert.equal(selected.python, python);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), [
    '/bin/bash',
    ['/Applications/Omni Reader/start-mac.command', '--resolve-json'],
  ]);
  assert.equal(calls[0][2].env.CADENCE_PYTHON, env.CADENCE_PYTHON);
  assert.equal(calls[0][2].cwd, '/Applications/Omni Reader');
});

test('development bridge surfaces incompatible override/migration diagnostics without falling back', async () => {
  let calls = 0;
  await assert.rejects(
    resolveCompanionPython(
      '/companion',
      { CADENCE_PYTHON: '/Intel Python/bin/python' },
      async () => {
        calls++;
        throw Object.assign(new Error('exit 1'), {
          stderr:
            'Bootstrap failed: CADENCE_PYTHON executes as x86_64; native arm64 is required. No fallback.',
        });
      },
    ),
    (error) =>
      error.code === 'BOOTSTRAP_UNAVAILABLE' &&
      error.status === 503 &&
      /CADENCE_PYTHON.*x86_64.*arm64/.test(error.message),
  );
  assert.equal(calls, 1);
});

test('development bridge rejects unvalidated or malformed selection instead of spawning another Python', async () => {
  for (const data of [
    { python: '/wrong/python', command: ['/other/python'], interpreter: { valid: true } },
    { python: '/Intel/python', command: ['/Intel/python'], interpreter: { valid: false } },
    {
      python: '/native/python',
      command: ['sh', '-c', '/native/python'],
      interpreter: { valid: true },
    },
  ]) {
    await assert.rejects(
      resolveCompanionPython('/companion', {}, async () => ({
        stdout: JSON.stringify(data),
        stderr: '',
      })),
      /invalid interpreter command/,
    );
  }
});

test('actual development resolver rejects a missing explicit interpreter read-only', async () => {
  await assert.rejects(
    resolveCompanionPython(undefined, {
      ...process.env,
      CADENCE_PYTHON: '/unavailable Omni Reader Python/bin/python',
    }),
    (error) =>
      error.code === 'BOOTSTRAP_UNAVAILABLE' &&
      /CADENCE_PYTHON/.test(error.message) &&
      /No fallback/.test(error.message),
  );
});
