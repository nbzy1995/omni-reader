"""Cleanup failures must not become Cancelled, Ready, or another heavy launch.

Controlled runtimes establish manager state/ownership behavior, not OS cleanup.
Actual owned-process regressions live beside this suite.
"""
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_manager import JobCancelled, ManagerError, ModelManager
from owned_process import ProcessControlError


def denied():
    return ManagerError('PROCESS_OBSERVATION_UNAVAILABLE',
                        'Process observation was denied (EPERM); owned cleanup is unverified.',
                        503, phase='process-control', component='process-owner')


class CleanupLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.home = Path(self.temp.name) / 'models'
        self.events = []
        self.instances = []
        self.allow_cleanup = True
        self.observation_denied = False
        self.wait_for_cancel = False
        self.fail_start = False
        self.started = threading.Event()
        fixture = self

        class Runtime:
            def __init__(self, spec, directory, voice, cancel, progress):
                self.spec, self.cancel = spec, cancel
                self.running = False
                fixture.instances.append(self)

            def start(self):
                fixture.events.append(('start', self.spec.id))
                self.running = True
                fixture.started.set()
                if fixture.wait_for_cancel:
                    if not self.cancel.wait(3):
                        raise AssertionError('Test cancellation was not delivered.')
                    raise JobCancelled()
                if fixture.fail_start:
                    raise RuntimeError('Controlled warmup failure.')

            def alive(self):
                fixture.events.append(('observe', self.spec.id))
                if fixture.observation_denied:
                    raise denied()
                return self.running

            def close(self):
                fixture.events.append(('close-attempt', self.spec.id))
                if not fixture.allow_cleanup:
                    raise denied()
                self.running = False
                fixture.events.append(('closed', self.spec.id))

            def narrate(self, body):
                fixture.events.append(('narrate', self.spec.id))
                return {'sourceText': body['text']}

        def install(spec, directory, cancel, progress):
            self.events.append(('install', spec.id))
            asset = directory / 'fixture.bin'
            asset.write_bytes(b'controlled-test-only')
            return [{'path': asset.name, 'size': asset.stat().st_size, 'scope': 'model'}]

        self.factory, self.installer = Runtime, install
        self.manager = ModelManager(self.home, installer=install, runtime_factory=Runtime, supported=lambda spec: None)
        update = self.manager._update

        def record_update(job, progress):
            self.events.append(('progress', progress['phase']))
            update(job, progress)

        self.manager._update = record_update

    def tearDown(self):
        self.allow_cleanup = True
        self.observation_denied = False
        self.manager.close()
        self.temp.cleanup()

    def idle(self, model='kokoro'):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            state = self.manager.state(model)
            if state['activeJob'] is None:
                return state
            time.sleep(.01)
        self.fail('Manager job did not terminate.')

    def install(self, model='kokoro'):
        self.manager.action(model, 'install')
        state = self.idle(model)
        self.assertTrue(state['ready'], state)

    def test_cancel_cleanup_failure_is_error_and_retains_startup_handle(self):
        self.wait_for_cancel = True
        self.allow_cleanup = False
        self.manager.action('kokoro', 'install')
        self.assertTrue(self.started.wait(2))
        self.manager.action('kokoro', 'cancel')
        state = self.idle()
        self.assertFalse(state['ready'])
        self.assertEqual(state['state'], 'error')
        self.assertEqual(state['error']['code'], 'PROCESS_OBSERVATION_UNAVAILABLE')
        self.assertEqual(state['error']['phase'], 'process-control')
        self.assertEqual(state['progress']['phase'], 'failed')
        self.assertIsNone(self.manager._job)
        self.assertEqual(self.manager._cleanup_pending, [('kokoro', self.instances[0])])
        self.assertTrue(self.instances[0].running)
        self.assertNotIn(('progress', 'cancelled'), self.events)
        self.assertNotIn(('progress', 'ready'), self.events)
        self.assertTrue(state['capabilities']['unload'])

    def test_cancel_is_published_only_after_verified_cleanup(self):
        self.wait_for_cancel = True
        self.manager.action('kokoro', 'install')
        self.assertTrue(self.started.wait(2))
        self.manager.action('kokoro', 'cancel')
        state = self.idle()
        self.assertEqual(state['progress']['phase'], 'cancelled')
        self.assertLess(self.events.index(('closed', 'kokoro')), self.events.index(('progress', 'cancelled')))
        self.assertFalse(self.instances[0].running)
        self.assertEqual(self.manager._cleanup_pending, [])

    def test_denied_native_preflight_does_not_reach_installer_or_runtime(self):
        self.manager._installer = None
        failure = ProcessControlError('PROCESS_OBSERVATION_UNAVAILABLE', 'ps denied (EPERM); no native process was started.')
        try:
            with patch('owned_process.recover_process_control', side_effect=failure), \
                    patch('native_runtime.install_model') as installer:
                self.manager.action('kokoro', 'install')
                state = self.idle()
            self.assertEqual(state['error']['code'], 'PROCESS_OBSERVATION_UNAVAILABLE')
            self.assertEqual(state['error']['phase'], 'process-control')
            self.assertFalse(state['ready'])
            self.assertIsNone(state['activeJob'])
            installer.assert_not_called()
            self.assertEqual(self.instances, [])
        finally:
            self.manager._installer = self.installer

    def test_cancel_below_runtime_cannot_bypass_global_cleanup_verification(self):
        self.manager._installer = None
        failure = ProcessControlError('PROCESS_CLEANUP_UNVERIFIED', 'Installer process cleanup remains unverified.')
        try:
            with patch('owned_process.recover_process_control'), \
                    patch('owned_process.assert_cleanup_verified', side_effect=failure), \
                    patch('native_runtime.install_model', side_effect=JobCancelled()):
                self.manager.action('kokoro', 'install')
                state = self.idle()
            self.assertEqual(state['error']['code'], 'PROCESS_CLEANUP_UNVERIFIED')
            self.assertEqual(state['progress']['phase'], 'failed')
            self.assertIsNone(state['activeJob'])
            self.assertNotIn(('progress', 'cancelled'), self.events)
            self.assertEqual(self.instances, [])
        finally:
            self.manager._installer = self.installer

    def test_warmup_and_cleanup_failure_clear_job_without_losing_runtime(self):
        self.fail_start = True
        self.allow_cleanup = False
        self.manager.action('kokoro', 'install')
        state = self.idle()
        self.assertEqual(state['error']['code'], 'PROCESS_OBSERVATION_UNAVAILABLE')
        self.assertIsNone(state['activeJob'])
        self.assertEqual(self.manager._cleanup_pending, [('kokoro', self.instances[0])])
        self.assertFalse(state['installed'])
        self.assertFalse((self.home / 'kokoro' / 'installed.json').exists())

    def test_failed_resident_cleanup_blocks_other_model_until_explicit_retry_succeeds(self):
        self.install()
        original = self.instances[0]
        self.allow_cleanup = False
        for attempt in range(2):
            with self.subTest(attempt=attempt):
                self.manager.action('qwen3-0.6b', 'install')
                state = self.idle('qwen3-0.6b')
                self.assertEqual(state['state'], 'error')
                self.assertFalse(state['ready'])
                self.assertIs(self.manager._resident, original)
                self.assertEqual(len(self.instances), 1)
                self.assertNotIn(('install', 'qwen3-0.6b'), self.events)
                self.assertIsNone(self.manager._job)
        with self.assertRaisesRegex(ManagerError, 'cleanup is unverified'):
            self.manager.narrate({'model': 'kokoro', 'text': 'Must not play.'})
        self.allow_cleanup = True
        self.install('qwen3-0.6b')
        self.assertLess(self.events.index(('closed', 'kokoro')), self.events.index(('install', 'qwen3-0.6b')))
        self.assertEqual(self.manager._cleanup_pending, [])
        self.assertIsNone(self.manager._cleanup_error)
        self.assertFalse(original.running)
        self.assertEqual(sum(runtime.running for runtime in self.instances), 1)

    def test_state_observation_failure_is_readable_nonready_and_recoverable_by_unload(self):
        self.install()
        original = self.instances[0]
        self.observation_denied = True
        self.allow_cleanup = False
        state = self.manager.state('kokoro')
        self.assertEqual(state['error']['code'], 'PROCESS_OBSERVATION_UNAVAILABLE')
        self.assertFalse(state['ready'])
        self.assertIs(self.manager._resident, original)
        observations = self.events.count(('observe', 'kokoro'))
        for _ in range(3):
            self.assertEqual(self.manager.state('kokoro')['state'], 'error')
        self.assertEqual(self.events.count(('observe', 'kokoro')), observations)
        self.manager.action('kokoro', 'unload')
        self.assertEqual(self.idle()['progress']['phase'], 'failed')
        self.assertIs(self.manager._resident, original)
        self.observation_denied = False
        self.allow_cleanup = True
        self.manager.action('kokoro', 'unload')
        state = self.idle()
        self.assertEqual(state['state'], 'installed')
        self.assertEqual(state['progress']['phase'], 'unloaded')
        self.assertIsNone(self.manager._resident)
        self.assertEqual(self.manager._cleanup_pending, [])

    def test_failed_close_retains_directory_lock_until_cleanup_is_verified(self):
        self.install()
        self.allow_cleanup = False
        with self.assertRaisesRegex(ManagerError, 'cleanup is unverified'):
            self.manager.close()
        self.assertIsNotNone(self.manager._home_lock)
        other = ModelManager(self.home, installer=self.installer, runtime_factory=self.factory, supported=lambda spec: None)
        try:
            with self.assertRaises(ManagerError) as error:
                other.action('kokoro', 'install')
            self.assertEqual(error.exception.code, 'MODEL_HOME_BUSY')
            self.allow_cleanup = True
            self.manager.close()
            self.assertIsNone(self.manager._home_lock)
            other.action('kokoro', 'install')
            deadline = time.monotonic() + 3
            while other.state('kokoro')['activeJob'] and time.monotonic() < deadline:
                time.sleep(.01)
            self.assertTrue(other.state('kokoro')['ready'])
        finally:
            self.allow_cleanup = True
            other.close()

    def test_state_during_model_switch_does_not_probe_a_runtime_being_closed(self):
        closing = threading.Event()
        release = threading.Event()
        base = self.factory

        class ClosingRuntime(base):
            def alive(self):
                if closing.is_set() and not release.is_set():
                    raise AssertionError('Status must not probe a runtime while cleanup owns it.')
                return super().alive()

            def close(self):
                closing.set()
                if not release.wait(3):
                    raise AssertionError('Test cleanup was not released.')
                super().close()

        self.manager._runtime_factory = ClosingRuntime
        self.install()
        self.manager._runtime_factory = base
        self.manager.action('qwen3-0.6b', 'install')
        try:
            self.assertTrue(closing.wait(2))
            state = self.manager.state('kokoro')
            self.assertFalse(state['ready'])
            self.assertIsNone(state['error'])
            self.assertEqual(state['activeJob']['model'], 'qwen3-0.6b')
        finally:
            release.set()
        self.assertTrue(self.idle('qwen3-0.6b')['ready'])

    def test_inflight_audio_is_not_published_after_unload_or_observation_failure(self):
        base = self.factory
        for interruption in ('unload', 'observation-denied'):
            with self.subTest(interruption=interruption):
                generating, release = threading.Event(), threading.Event()

                class DelayedRuntime(base):
                    def narrate(self, body):
                        generating.set()
                        if not release.wait(3):
                            raise AssertionError('Test generation was not released.')
                        return {'sourceText': body['text'], 'audioBase64': 'controlled-late-result'}

                self.manager._runtime_factory = DelayedRuntime
                self.install()
                results, errors = [], []

                def generate():
                    try:
                        results.append(self.manager.narrate({'model': 'kokoro', 'text': 'Controlled public test prose.'}))
                    except Exception as exc:
                        errors.append(exc)

                thread = threading.Thread(target=generate)
                thread.start()
                try:
                    self.assertTrue(generating.wait(2))
                    if interruption == 'unload':
                        self.manager.action('kokoro', 'unload')
                        self.assertEqual(self.idle()['state'], 'installed')
                    else:
                        self.observation_denied = True
                        self.assertEqual(self.manager.state('kokoro')['state'], 'error')
                finally:
                    release.set()
                    thread.join(3)
                    self.observation_denied = False
                self.assertFalse(thread.is_alive())
                self.assertEqual(results, [])
                self.assertEqual(len(errors), 1)
                self.assertIsInstance(errors[0], ManagerError)
                expected = 'GENERATION_CANCELLED' if interruption == 'unload' else 'PROCESS_OBSERVATION_UNAVAILABLE'
                self.assertEqual(errors[0].code, expected)
                if interruption == 'observation-denied':
                    self.manager.action('kokoro', 'unload')
                    self.assertEqual(self.idle()['state'], 'installed')


if __name__ == '__main__':
    unittest.main()
