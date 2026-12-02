"""Real subprocess diagnostics; no model fixtures as speech."""
from pathlib import Path
import os
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from diagnostics import diagnostic_text
from model_manager import ManagerError, ModelManager, support_error
from model_catalog import selected_spec
from native_runtime import ProcessChannel, run_install_command
from process_test_support import require_process_control
from test_model_manager import FakeRuntime, tiny_install


class NativeDiagnosticTests(unittest.TestCase):
    def test_dependency_exit_retains_exact_error_stage_and_exit_code(self):
        require_process_control(self)
        command = [sys.executable, '-c', 'import sys; print("ERROR: fixture-wheel has no matching distribution", file=sys.stderr); sys.exit(23)']
        with self.assertRaises(ManagerError) as raised:
            run_install_command(command, os.environ.copy(), threading.Event(), lambda _: None, component='aligner')
        error = raised.exception.as_dict()
        self.assertEqual(error['phase'], 'dependencies')
        self.assertEqual(error['component'], 'aligner')
        self.assertEqual(error['exitCode'], 23)
        self.assertIn('ERROR: fixture-wheel has no matching distribution', error['diagnostics'])
        self.assertIn('fixture-wheel', error['message'])

    def test_diagnostics_are_bounded_and_remove_credentials(self):
        output = 'x' * 15000 + '\nERROR: https://user:secret@example.invalid/?token=hf_abcdefgh12345678 ' + str(Path.home()) + '/a'
        text = diagnostic_text(output)
        self.assertLessEqual(len(text), 12000)
        self.assertNotIn('secret', text)
        self.assertNotIn('hf_abcdefgh12345678', text)
        self.assertNotIn(str(Path.home()), text)
        self.assertIn('ERROR:', text)

    def test_preparation_exit_reports_import_failure_and_code(self):
        require_process_control(self)
        channel = ProcessChannel([sys.executable, '-c', 'import sys; print("ImportError: fixture backend missing", file=sys.stderr); sys.exit(7)'], os.environ.copy())
        try:
            with self.assertRaises(ManagerError) as raised:
                channel.wait('ready', cancel=threading.Event(), progress=lambda _: None, timeout=5)
            self.assertEqual(raised.exception.exit_code, 7)
            self.assertIn('fixture backend missing', raised.exception.diagnostics)
        finally:
            channel.close()

    def test_narration_exit_does_not_export_source_or_library_output(self):
        require_process_control(self)
        script = 'import sys; line=sys.stdin.readline(); print(line, file=sys.stderr); sys.exit(8)'
        channel = ProcessChannel([sys.executable, '-c', script], os.environ.copy())
        try:
            with self.assertRaises(ManagerError) as raised:
                channel.request('narrate', {'text': 'Private test sentence.'}, threading.Event(), lambda _: None, timeout=5)
            self.assertIsNone(raised.exception.diagnostics)
            self.assertNotIn('Private', str(raised.exception))
        finally:
            channel.close()

    def test_failure_survives_restart_and_retry_clears_it(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp) / 'models'
            def failed(spec, directory, cancel, progress):
                progress({'phase': 'dependencies', 'component': 'tts'})
                raise ManagerError('DEPENDENCY_INSTALL_FAILED', 'Fixture dependency failed.', diagnostics='ERROR: fixture', phase='dependencies', component='tts', exit_code=1)
            manager = ModelManager(home, installer=failed, runtime_factory=FakeRuntime, supported=lambda _: None)
            manager.action('qwen3-0.6b', 'install')
            job = manager._job
            if job:
                job.thread.join(3)
            first = manager.state('qwen3-0.6b')
            self.assertEqual(first['error']['phase'], 'dependencies')
            self.assertEqual(first['progress']['phase'], 'failed')
            self.assertFalse(first['ready'])
            manager.close()
            manager = ModelManager(home, installer=tiny_install, runtime_factory=FakeRuntime, supported=lambda _: None)
            try:
                self.assertEqual(manager.state('qwen3-0.6b')['error'], first['error'])
                manager.action('qwen3-0.6b', 'install')
                job = manager._job
                if job:
                    job.thread.join(3)
                self.assertEqual(manager.state('qwen3-0.6b')['state'], 'ready')
                self.assertIsNone(manager.state('qwen3-0.6b')['error'])
                self.assertFalse((home / 'qwen3-0.6b' / 'last-error.json').exists())
            finally:
                manager.close()

    def test_unsupported_python_reports_actual_version_without_installing(self):
        with patch('model_manager.sys.version_info', (3, 14, 4)), patch('platform.python_version', return_value='3.14.4'):
            self.assertIn('3.14.4', support_error(selected_spec('qwen3-0.6b')))
            with tempfile.TemporaryDirectory() as temp:
                manager = ModelManager(Path(temp) / 'untouched')
                with self.assertRaises(ManagerError) as raised:
                    manager.action('qwen3-0.6b', 'install')
                self.assertEqual(raised.exception.phase, 'bootstrap')
                self.assertFalse(manager.home.exists())
                manager.close()



if __name__ == '__main__':
    unittest.main()
