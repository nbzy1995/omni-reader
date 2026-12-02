"""Architecture checks use simulated host probes, never install packages."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bootstrap import HostFacts, PythonProbe
from model_catalog import selected_spec
from model_manager import ManagerError, OWNER
from native_runtime import NativeRuntime, install_model
import json


class RuntimeArchitectureTests(unittest.TestCase):
    def test_rosetta_runtime_is_preserved_and_recreated_with_native_prefix(self):
        commands, downloads, progress = [], [], []
        host = HostFacts('Darwin', 'arm64', 'arm64')
        def probe(path, host=None):
            path = str(path)
            if path == sys.executable:
                return PythonProbe(True, path, ('/usr/bin/arch', '-arm64', path), '3.12.13', 'arm64')
            python = Path(path)
            native = python.is_file() and python.read_text() == 'arm64 fixture'
            return PythonProbe(native, path, ('/usr/bin/arch', '-arm64', path), '3.12.13',
                               'arm64' if native else 'x86_64', prefix=str(python.parent.parent), base_prefix='/fixture/base',
                               error='' if native else 'Interpreter executes as x86_64; this host requires native arm64.')
        def command(argv, env, cancel, report, **kwargs):
            commands.append(argv)
            self.assertEqual(argv[:2], ['/usr/bin/arch', '-arm64'])
            if 'venv' in argv:
                venv = Path(argv[-1]); (venv / 'bin').mkdir(parents=True)
                (venv / 'bin/python').write_text('arm64 fixture')
                (venv / 'pyvenv.cfg').write_text('include-system-site-packages = false')
        class Downloads:
            def __init__(self, argv, env):
                self.component = argv[argv.index('--component') + 1]
                downloads.append((self.component, argv))
            def wait(self, *args, **kwargs): return {'requiredFiles': []}
            def close(self): pass
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp); runtime_home = home / '.runtimes'; runtime_home.mkdir()
            (runtime_home / 'owner.json').write_text(json.dumps(OWNER))
            old = runtime_home / 'tts'; (old / 'bin').mkdir(parents=True)
            (old / 'bin/python').write_text('x86_64 fixture')
            (old / 'pyvenv.cfg').write_text('old interpreter')
            assets = home / 'qwen3-0.6b/assets'; assets.mkdir(parents=True)
            (assets / 'sentinel.weights').write_bytes(b'unchanged model weights')
            with patch('native_runtime.detect_host', return_value=host), patch('native_runtime.probe_python', probe), patch('native_runtime.run_install_command', command), patch('native_runtime.ProcessChannel', Downloads):
                install_model(selected_spec('qwen3-0.6b'), assets.parent, threading.Event(), progress.append)
            backups = list(runtime_home.glob('tts-backup-*'))
            self.assertEqual(len(backups), 1)
            self.assertEqual((backups[0] / 'bin/python').read_text(), 'x86_64 fixture')
            self.assertEqual((old / 'bin/python').read_text(), 'arm64 fixture')
            self.assertEqual((assets / 'sentinel.weights').read_bytes(), b'unchanged model weights')
            self.assertEqual([item[0] for item in downloads], ['tts', 'aligner', 'verifier'])
            self.assertTrue(all(argv[:2] == ['/usr/bin/arch', '-arm64'] for _, argv in downloads))
            self.assertTrue(any('Preserved' in event.get('message', '') for event in progress))
            self.assertEqual(len([argv for argv in commands if 'venv' in argv]), 2)

    def test_load_rejects_old_architecture_before_launching_a_worker(self):
        spec = selected_spec('qwen3-0.6b')
        runtime = NativeRuntime(spec, Path('/fixture/qwen3-0.6b'), spec.default_voice, threading.Event(), lambda _: None)
        invalid = PythonProbe(False, '/fixture/python', ('/fixture/python',), '3.12.13', 'x86_64', error='native arm64 required')
        with patch('native_runtime.probe_python', return_value=invalid), patch('native_runtime.ProcessChannel') as channel:
            with self.assertRaises(ManagerError) as caught:
                runtime.start()
            channel.assert_not_called()
        self.assertEqual(caught.exception.code, 'RUNTIME_PYTHON_UNSUPPORTED')
        self.assertEqual(caught.exception.phase, 'initializing')
        self.assertEqual(caught.exception.component, 'tts')
        self.assertIn('native arm64 required', str(caught.exception))

    def test_supported_but_nonisolated_interpreter_is_not_reused(self):
        spec = selected_spec('qwen3-0.6b')
        runtime = NativeRuntime(spec, Path('/fixture/qwen3-0.6b'), spec.default_voice, threading.Event(), lambda _: None)
        global_python = PythonProbe(True, '/fixture/python', ('/fixture/python',), '3.12.13', 'arm64', prefix='/global', base_prefix='/global')
        with patch('native_runtime.probe_python', return_value=global_python), patch('native_runtime.ProcessChannel') as channel:
            with self.assertRaises(ManagerError):
                runtime._channel('aligner')
            channel.assert_not_called()


if __name__ == '__main__':
    unittest.main()
