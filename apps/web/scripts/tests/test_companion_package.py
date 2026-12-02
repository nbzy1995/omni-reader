"""A source checkout passing tests must also produce a self-contained download."""
import ast
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

SPEC = importlib.util.spec_from_file_location(
    'package_companion', Path(__file__).resolve().parents[1] / 'package-companion.py'
)
package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(package)


class CompanionPackageTests(unittest.TestCase):
    def test_every_direct_local_import_is_in_download_allowlist(self):
        companion = package.ROOT.parent / 'companion'
        for filename in package.FILES:
            if not filename.endswith('.py'):
                continue
            for node in ast.walk(ast.parse((companion / filename).read_text())):
                if isinstance(node, ast.ImportFrom) and node.module:
                    dependency = node.module.split('.')[0] + '.py'
                    if (companion / dependency).is_file():
                        self.assertIn(dependency, package.FILES, f'{filename} requires {dependency}')

    def test_downloaded_archive_imports_manager_without_checkout_modules(self):
        package.main()
        archive = package.ROOT / 'public/downloads/cadence-local-bridge.zip'
        with tempfile.TemporaryDirectory() as directory:
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(directory)
            unpacked = Path(directory) / 'cadence-local-bridge'
            result = subprocess.run(
                [sys.executable, '-B', '-c', 'import bootstrap, diagnostics, model_manager, native_runtime; print(diagnostics.runtime_facts()["python"]); print(bootstrap.detect_host().physical_arch)'],
                cwd=unpacked, capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_downloaded_launcher_check_contains_helper_and_is_read_only(self):
        package.main()
        archive = package.ROOT / 'public/downloads/cadence-local-bridge.zip'
        with tempfile.TemporaryDirectory(prefix='Omni Reader package ') as directory:
            with zipfile.ZipFile(archive) as bundle:
                bundle.extractall(directory)
            unpacked = Path(directory) / 'cadence-local-bridge'
            before = {str(path.relative_to(unpacked)): path.read_bytes() for path in unpacked.rglob('*') if path.is_file()}
            result = subprocess.run([sys.executable, '-I', '-B', str(unpacked / 'bootstrap.py'), '--check'],
                                    cwd=unpacked, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('prepared ready: false', result.stdout)
            self.assertEqual({str(path.relative_to(unpacked)): path.read_bytes() for path in unpacked.rglob('*') if path.is_file()}, before)
            self.assertFalse((unpacked / '.venv').exists())
            self.assertFalse((unpacked / '.cadence-environments').exists())


if __name__ == '__main__':
    unittest.main()
