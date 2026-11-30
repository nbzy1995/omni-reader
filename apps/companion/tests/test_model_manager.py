"""Lifecycle/HTTP contract tests. These do not download or execute real models."""
from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_manager import JobCancelled, ManagerError, ModelManager
from native_runtime import install_model, process_environment, run_install_command


class FakeRuntime:
    events = []
    instances = []
    fail_start = False

    def __init__(self, spec, directory, voice, cancel, progress):
        self.spec, self.cancel = spec, cancel
        self.running = False
        self.instances.append(self)

    def start(self):
        self.events.append(('start', self.spec.id))
        if self.fail_start:
            raise RuntimeError('The fixture intentionally failed to warm up.')
        self.running = True

    def alive(self):
        return self.running

    def close(self):
        self.events.append(('close', self.spec.id))
        self.running = False

    def narrate(self, body):
        return {'model': self.spec.id, 'sourceText': body['text'], 'timing': self.spec.timing}


def tiny_install(spec, directory, cancel, progress):
    if cancel.is_set():
        raise JobCancelled()
    asset = directory / 'tiny-weights.fixture'
    asset.write_bytes(b'not-a-real-model')
    progress({'phase': 'verifying', 'completed': 1, 'total': 1, 'unit': 'files', 'message': 'Tiny test fixture verified.'})
    return [{'path': asset.name, 'size': asset.stat().st_size, 'scope': 'model'}]


class ManagerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name) / 'models'
        FakeRuntime.events = []
        FakeRuntime.instances = []
        FakeRuntime.fail_start = False
        self.manager = ModelManager(self.home, installer=tiny_install, runtime_factory=FakeRuntime, supported=lambda spec: None)

    def tearDown(self):
        self.manager.close()
        self.temp.cleanup()

    def idle(self, model_id='kokoro'):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            result = self.manager.state(model_id)
            if not result['activeJob']:
                return result
            time.sleep(.01)
        self.fail('Test job did not complete.')

    def install(self, model_id='kokoro'):
        self.manager.action(model_id, 'install')
        result = self.idle(model_id)
        self.assertEqual(result['state'], 'ready', result)
        return result

    def test_package_presence_does_not_mean_installed(self):
        self.assertEqual(self.manager.state('kokoro')['state'], 'not-installed')
        self.assertFalse(self.home.exists())

    def test_synthesis_identity_survives_voice_and_lifecycle_changes(self):
        identity = self.manager.state('kokoro')['synthesisIdentity']
        self.assertRegex(identity, r'^cadence-native-v1:[0-9a-f]{64}$')
        self.assertEqual(self.install()['synthesisIdentity'], identity)
        result = self.manager.narrate({'model': 'kokoro', 'text': 'Fresh fixture speech.', 'voice': 'af_heart'})
        self.assertEqual(result['synthesisIdentity'], identity)
        self.manager.action('kokoro', 'load', voice='af_bella')
        state = self.idle()
        self.assertEqual(state['voice'], 'af_bella')
        self.assertEqual(state['synthesisIdentity'], identity)
        self.manager.action('kokoro', 'unload')
        self.assertEqual(self.idle()['synthesisIdentity'], identity)
        self.manager.close()
        restarted = ModelManager(self.home, supported=lambda spec: None)
        try:
            self.assertEqual(restarted.state('kokoro')['synthesisIdentity'], identity)
        finally:
            restarted.close()

    def test_synthesis_identity_changes_with_spec_dependencies_and_engine(self):
        spec = self.manager.specs['kokoro']
        fixture = Path(self.temp.name) / 'companion-source'
        fixture.mkdir()
        for name in ('requirements.txt', spec.requirements, 'requirements-aligner.txt', 'model_catalog.py', 'speech_engine.py', 'managed_worker.py'):
            (fixture / name).write_text('original fixture\n')
        with patch('model_manager.HERE', fixture):
            original = self.manager.state('kokoro')['synthesisIdentity']
            for field, value in (('revision', 'a-different-pinned-revision'), ('precision', 'bfloat16'), ('device', 'mps')):
                with self.subTest(field=field):
                    self.manager.specs['kokoro'] = replace(spec, **{field: value})
                    self.assertNotEqual(self.manager.state('kokoro')['synthesisIdentity'], original)
            self.manager.specs['kokoro'] = spec
            for name in (spec.requirements, 'speech_engine.py'):
                with self.subTest(file=name):
                    (fixture / name).write_text('updated fixture\n')
                    self.assertNotEqual(self.manager.state('kokoro')['synthesisIdentity'], original)
                    (fixture / name).write_text('original fixture\n')
            self.assertEqual(self.manager.state('kokoro')['synthesisIdentity'], original)

    def test_resident_identity_cannot_relabel_audio_after_a_source_update(self):
        identity = self.install()['synthesisIdentity']
        with patch('model_manager.fingerprint', return_value='b' * 64):
            self.assertEqual(self.manager.state('kokoro')['synthesisIdentity'], identity)
            with patch.object(FakeRuntime, 'narrate', return_value={'synthesisIdentity': 'worker-supplied-identity'}):
                result = self.manager.narrate({'model': 'kokoro', 'text': 'An existing worker.'})
            self.assertEqual(result['synthesisIdentity'], identity)
            self.manager.action('kokoro', 'unload')
            self.assertEqual(self.idle()['synthesisIdentity'], 'cadence-native-v1:' + 'b' * 64)

    def test_install_load_unload_and_remove_are_real_lifecycle_states(self):
        self.install()
        self.assertTrue((self.home / 'kokoro' / 'installed.json').exists())
        self.manager.action('kokoro', 'unload')
        self.assertEqual(self.idle()['state'], 'installed')
        self.assertFalse(any(instance.running for instance in FakeRuntime.instances))
        self.manager.action('kokoro', 'load')
        self.assertEqual(self.idle()['state'], 'ready')
        self.manager.action('kokoro', 'remove')
        self.assertEqual(self.idle()['state'], 'not-installed')
        self.assertFalse((self.home / 'kokoro').exists())

    def test_failed_warmup_does_not_mark_install_complete(self):
        FakeRuntime.fail_start = True
        self.manager.action('kokoro', 'install')
        state = self.idle()
        self.assertEqual(state['state'], 'error')
        self.assertFalse(state['installed'])
        self.assertFalse((self.home / 'kokoro' / 'installed.json').exists())

    def test_restart_reuses_verified_files_without_claiming_loaded(self):
        self.install()
        self.manager.close()
        other = ModelManager(self.home, supported=lambda spec: None)
        try:
            self.assertEqual(other.state('kokoro')['state'], 'installed')
            self.assertFalse(other.state('kokoro')['ready'])
        finally:
            other.close()

    def test_second_companion_cannot_mutate_the_same_shared_runtime(self):
        self.install()
        other = ModelManager(self.home, installer=tiny_install, runtime_factory=FakeRuntime, supported=lambda spec: None)
        try:
            with self.assertRaisesRegex(ManagerError, 'Another companion'):
                other.action('kokoro', 'load')
            self.assertEqual(self.manager.state('kokoro')['state'], 'ready')
        finally:
            other.close()

    def test_missing_or_truncated_asset_invalidates_installation(self):
        self.install()
        self.manager.action('kokoro', 'unload')
        self.idle()
        (self.home / 'kokoro' / 'tiny-weights.fixture').write_bytes(b'x')
        self.assertEqual(self.manager.state('kokoro')['state'], 'not-installed')
        with self.assertRaisesRegex(ManagerError, 'Install this model'):
            self.manager.action('kokoro', 'load')

    def test_unknown_ids_precision_and_command_injection_have_no_effect(self):
        for model_id in ('../kokoro', 'qwen3-9b', 'kokoro;echo BAD'):
            with self.assertRaises(ManagerError):
                self.manager.action(model_id, 'install')
        with self.assertRaisesRegex(ManagerError, 'precision'):
            self.manager.action('kokoro', 'install', precision='q4')
        with self.assertRaisesRegex(ManagerError, 'voice'):
            self.manager.action('kokoro', 'install', voice='/tmp/voice.pt')
        self.assertFalse(self.home.exists())

    def test_one_active_job_and_duplicate_action_does_not_start_twice(self):
        entered, release = threading.Event(), threading.Event()
        calls = []
        def slow(spec, directory, cancel, progress):
            calls.append(spec.id)
            entered.set()
            release.wait(3)
            return tiny_install(spec, directory, cancel, progress)
        self.manager._installer = slow
        first = self.manager.action('kokoro', 'install')
        self.assertTrue(entered.wait(2))
        repeated = self.manager.action('kokoro', 'install')
        self.assertEqual(first['activeJob']['id'], repeated['activeJob']['id'])
        with self.assertRaisesRegex(ManagerError, 'Another model job'):
            self.manager.action('qwen3-1.7b', 'install')
        release.set()
        self.assertEqual(self.idle()['state'], 'ready')
        self.assertEqual(calls, ['kokoro'])

    def test_cancel_retains_partial_files_but_not_installed_or_ready(self):
        entered = threading.Event()
        def cancellable(spec, directory, cancel, progress):
            (directory / 'partial.fixture').write_bytes(b'resumable')
            entered.set()
            cancel.wait(3)
            raise JobCancelled()
        self.manager._installer = cancellable
        self.manager.action('kokoro', 'install')
        self.assertTrue(entered.wait(2))
        self.manager.action('kokoro', 'cancel')
        state = self.idle()
        self.assertEqual(state['state'], 'not-installed')
        self.assertEqual(state['progress']['phase'], 'cancelled')
        self.assertTrue((self.home / 'kokoro' / 'partial.fixture').exists())
        self.assertFalse(FakeRuntime.instances)

    def test_stale_cancel_cannot_stop_a_newer_job(self):
        entered, release = threading.Event(), threading.Event()
        def slow(spec, directory, cancel, progress):
            entered.set(); release.wait(3)
            return tiny_install(spec, directory, cancel, progress)
        self.manager._installer = slow
        state = self.manager.action('kokoro', 'install')
        self.assertTrue(entered.wait(2))
        with self.assertRaisesRegex(ManagerError, 'newer job was not cancelled'):
            self.manager.action('kokoro', 'cancel', jobId='an-older-job')
        self.assertFalse(self.manager._job.cancel.is_set())
        self.manager.action('kokoro', 'cancel', jobId=state['activeJob']['id'])
        release.set()
        self.assertEqual(self.idle()['state'], 'not-installed')

    def test_unload_and_remove_interrupt_abandoned_narration(self):
        for action in ('unload', 'remove'):
            with self.subTest(action=action):
                entered = threading.Event()
                class BlockingRuntime(FakeRuntime):
                    def __init__(self, *args):
                        super().__init__(*args)
                        self.stopped = threading.Event()
                    def narrate(self, body):
                        entered.set()
                        self.stopped.wait(3)
                        raise ManagerError('GENERATION_CANCELLED', 'The test runtime was stopped.')
                    def close(self):
                        super().close()
                        self.stopped.set()
                self.manager._runtime_factory = BlockingRuntime
                self.install()
                errors = []
                def narrate():
                    try:
                        self.manager.narrate({'model': 'kokoro', 'voice': 'af_heart', 'text': 'Abandoned prefetch.'})
                    except ManagerError as exc:
                        errors.append(exc.code)
                thread = threading.Thread(target=narrate)
                thread.start()
                self.assertTrue(entered.wait(2))
                self.manager.action('kokoro', action)
                state = self.idle()
                thread.join(2)
                self.assertFalse(thread.is_alive())
                self.assertEqual(errors, ['GENERATION_CANCELLED'])
                self.assertEqual(state['state'], 'installed' if action == 'unload' else 'not-installed')

    def test_switch_closes_previous_runtime_before_starting_another(self):
        self.install('kokoro')
        self.install('qwen3-1.7b')
        events = FakeRuntime.events
        self.assertLess(events.index(('close', 'kokoro')), events.index(('start', 'qwen3-1.7b')))
        self.assertEqual(sum(instance.running for instance in FakeRuntime.instances), 1)
        self.assertEqual(self.manager.state('kokoro')['state'], 'installed')
        self.assertEqual(self.manager.state('qwen3-0.6b')['state'], 'not-installed')

    def test_exited_runtime_reports_error_without_changing_model(self):
        self.install('qwen3-1.7b')
        FakeRuntime.instances[-1].running = False
        state = self.manager.state('qwen3-1.7b')
        self.assertEqual(state['state'], 'error')
        self.assertEqual(state['error']['code'], 'RUNTIME_EXITED')
        self.assertEqual(state['id'], 'qwen3-1.7b')
        self.assertTrue(state['installed'])

    def test_narration_never_installs_or_selects_a_different_model(self):
        body = {'model': 'qwen3-1.7b', 'voice': 'Ryan', 'text': 'Exact text.'}
        with self.assertRaisesRegex(ManagerError, 'Load this model'):
            self.manager.narrate(body)
        self.assertFalse(self.home.exists())
        self.install()
        with self.assertRaises(ManagerError):
            self.manager.narrate(body)
        self.assertEqual(self.manager.state('kokoro')['state'], 'ready')

    def test_remove_refuses_unowned_or_symlink_directory(self):
        target = self.home / 'kokoro'
        target.mkdir(parents=True)
        (target / 'keep.txt').write_text('user data')
        with self.assertRaisesRegex(ManagerError, 'not owned'):
            self.manager.action('kokoro', 'remove')
        self.assertTrue((target / 'keep.txt').exists())
        target.rename(self.home / 'keep')
        target.symlink_to(self.home / 'keep', target_is_directory=True)
        with self.assertRaisesRegex(ManagerError, 'symbolic link'):
            self.manager.action('kokoro', 'remove')

    def test_native_http_contract_unknown_fields_and_origins(self):
        from fastapi.testclient import TestClient
        import bridge
        with patch.object(bridge, 'MANAGER', self.manager), TestClient(bridge.app) as client:
            self.assertTrue(client.get('/health').json()['modelManager'])
            self.assertEqual(client.get('/v1/models/kokoro').json()['state'], 'not-installed')
            self.assertEqual(client.post('/v1/models/kokoro/install', json={'command': 'anything'}).status_code, 422)
            self.assertEqual(client.post('/v1/models/kokoro/install', headers={'Origin': 'https://untrusted.invalid'}, json={}).status_code, 403)
            response = client.post('/v1/models/kokoro/install', json={})
            self.assertIn(response.status_code, (200, 202))
            self.assertEqual(self.idle()['state'], 'ready')
            result = client.post('/v1/narrate', json={'model': 'kokoro', 'text': 'Hello.'}).json()
            self.assertEqual(result['sourceText'], 'Hello.')
            self.assertEqual(result['synthesisIdentity'], client.get('/v1/models/kokoro').json()['synthesisIdentity'])

    def test_shared_runtime_environments_and_aligner_weights_are_not_duplicated(self):
        from model_manager import OWNER
        from native_runtime import PROTOCOL
        created = []
        def fake_command(command, env, cancel, progress, **kwargs):
            if command[1:3] == ['-m', 'venv']:
                path = Path(command[3]); created.append(path)
                (path / 'bin').mkdir(parents=True)
                (path / 'bin' / 'python').write_bytes(b'fixture interpreter')
                (path / 'pyvenv.cfg').write_text('include-system-site-packages = false')
            self.assertNotIn('--user', command)
        class Downloads:
            def __init__(self, command, env):
                self.directory = Path(command[command.index('--directory') + 1])
                self.component = command[command.index('--component') + 1]
            def wait(self, *args, **kwargs):
                base = self.directory if self.component == 'tts' else self.directory.parent / '.runtimes'
                relative = 'asset.fixture' if self.component == 'tts' else 'aligner-assets/asset.fixture'
                path = base / relative; path.parent.mkdir(parents=True, exist_ok=True); path.write_bytes(b'fixture')
                return {'requiredFiles': [{'scope': 'model' if self.component == 'tts' else 'runtime', 'path': relative, 'size': 7}]}
            def close(self): pass
        with patch('native_runtime.run_install_command', fake_command), patch('native_runtime.ProcessChannel', Downloads):
            for model_id in ('qwen3-0.6b', 'qwen3-1.7b'):
                directory = self.manager._directory(model_id, create=True)
                result = install_model(self.manager.specs[model_id], directory, threading.Event(), lambda p: None)
                self.assertTrue(any(item['path'] == 'aligner-assets/asset.fixture' for item in result))
        self.assertEqual(sorted(path.name for path in created), ['aligner', 'tts'])
        shared_asset = self.home / '.runtimes' / 'aligner-assets' / 'asset.fixture'
        self.manager.action('qwen3-0.6b', 'remove')
        self.idle('qwen3-0.6b')
        self.assertTrue(shared_asset.exists())

    def test_subprocess_install_cancellation_reaps_child(self):
        cancel, started = threading.Event(), threading.Event()
        actual_popen = subprocess.Popen
        children, errors = [], []
        def capture(*args, **kwargs):
            child = actual_popen(*args, **kwargs)
            children.append(child); started.set(); return child
        def run():
            try:
                run_install_command([sys.executable, '-c', 'import time; time.sleep(60)'], os.environ.copy(), cancel, lambda p: None)
            except JobCancelled:
                errors.append('cancelled')
        with patch('native_runtime.subprocess.Popen', capture):
            thread = threading.Thread(target=run)
            thread.start()
            self.assertTrue(started.wait(2))
            cancel.set(); thread.join(4)
        self.assertFalse(thread.is_alive())
        self.assertIsNotNone(children[0].poll())
        self.assertEqual(errors, ['cancelled'])


if __name__ == '__main__':
    unittest.main()
