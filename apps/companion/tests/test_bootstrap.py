"""Bootstrap subprocess/protocol tests; mocked arm64 probes are not Mac execution evidence."""
from dataclasses import replace
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import bootstrap

HERE = Path(__file__).resolve().parents[1]
APPLE_ROSETTA = bootstrap.HostFacts('Darwin', 'x86_64', 'arm64', True)


def native_probe(path, *, base='/native/Python 3.12/bin/python3.12', venv=False):
    path = str(path)
    return bootstrap.PythonProbe(True, path, ('/usr/bin/arch', '-arm64', path), '3.12.16', 'arm64',
                                 base, str(Path(path).parent.parent) if venv else '/native/base', '/native/base')


def snapshot(root):
    result = {}
    for path in root.rglob('*'):
        key = str(path.relative_to(root))
        result[key] = ('link', os.readlink(path)) if path.is_symlink() else ('directory',) if path.is_dir() else ('file', path.read_bytes())
    return result


class BootstrapProbeTests(unittest.TestCase):
    def test_physical_apple_silicon_is_detected_under_rosetta(self):
        for arm_capability, translated in [(1, 1), (None, 1), (1, None)]:
            with self.subTest(arm=arm_capability, translated=translated), \
                    patch('bootstrap.platform.system', return_value='Darwin'), \
                    patch('bootstrap.platform.machine', return_value='x86_64'), \
                    patch('bootstrap._sysctl_int', side_effect=lambda key: translated if key == 'sysctl.proc_translated' else arm_capability):
                host = bootstrap.detect_host()
                self.assertEqual(host.physical_arch, 'arm64')
                self.assertEqual(host.process_arch, 'x86_64')
                self.assertTrue(host.rosetta)

    def test_native_and_intel_mac_are_not_conflated(self):
        with patch('bootstrap.platform.system', return_value='Darwin'), patch('bootstrap._sysctl_int', return_value=0), \
                patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 1, '', 'Bad CPU type in executable')):
            with patch('bootstrap.platform.machine', return_value='arm64'):
                self.assertEqual(bootstrap.detect_host().physical_arch, 'arm64')
            with patch('bootstrap.platform.machine', return_value='x86_64'):
                self.assertEqual(bootstrap.detect_host().physical_arch, 'x86_64')

    def test_denied_sysctls_use_a_bounded_native_executable_probe(self):
        with patch('bootstrap.platform.system', return_value='Darwin'), patch('bootstrap.platform.machine', return_value='x86_64'), \
                patch('bootstrap._sysctl_int', return_value=None), \
                patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 0, '', '')) as run:
            host = bootstrap.detect_host()
        self.assertEqual(host, APPLE_ROSETTA)
        run.assert_called_once_with(('/usr/bin/arch', '-arm64', '/usr/bin/true'), timeout=5)

    def test_rejected_unavailable_and_timed_out_arm_launch_do_not_establish_arm(self):
        for failure in [subprocess.CompletedProcess([], 1, '', 'Bad CPU type in executable'),
                        PermissionError('Operation not permitted'),
                        subprocess.TimeoutExpired(['/usr/bin/arch'], 5)]:
            with self.subTest(failure=type(failure).__name__), patch('bootstrap.platform.system', return_value='Darwin'), \
                    patch('bootstrap.platform.machine', return_value='x86_64'), patch('bootstrap._sysctl_int', return_value=None), \
                    patch('bootstrap._result', side_effect=failure if isinstance(failure, Exception) else None,
                          return_value=failure):
                host = bootstrap.detect_host()
            self.assertEqual(host, bootstrap.HostFacts('Darwin', 'x86_64', 'x86_64', False))

    def test_arm_executable_probe_only_runs_when_existing_evidence_does_not_establish_arm(self):
        for process_arch, arm_capability, translated in [('arm64', None, None), ('x86_64', 1, None), ('x86_64', None, 1)]:
            with self.subTest(process_arch=process_arch, arm=arm_capability, translated=translated), \
                    patch('bootstrap.platform.system', return_value='Darwin'), patch('bootstrap.platform.machine', return_value=process_arch), \
                    patch('bootstrap._sysctl_int', side_effect=lambda key: translated if key == 'sysctl.proc_translated' else arm_capability), \
                    patch('bootstrap._result') as run:
                self.assertEqual(bootstrap.detect_host().physical_arch, 'arm64')
                run.assert_not_called()
        with patch('bootstrap.platform.system', return_value='Linux'), patch('bootstrap.platform.machine', return_value='x86_64'), \
                patch('bootstrap._sysctl_int') as sysctl, patch('bootstrap._result') as run:
            self.assertEqual(bootstrap.detect_host(), bootstrap.HostFacts('Linux', 'x86_64', 'x86_64'))
            sysctl.assert_not_called()
            run.assert_not_called()

    def probe_reply(self, architecture='arm64', version='3.12.16', system='Darwin'):
        return json.dumps({'version': version, 'versionInfo': [int(item) for item in version.split('.')[:2]],
                           'architecture': architecture, 'system': system, 'baseExecutable': '/native/python3.12',
                           'prefix': '/native/base', 'basePrefix': '/native/base', 'implementation': 'cpython'})

    def test_probe_forces_and_verifies_native_execution_without_splitting_a_spaced_path(self):
        path = '/Applications/Python 3.12/bin/python3.12'
        with patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 0, self.probe_reply(), '')) as run:
            result = bootstrap.probe_python(path, APPLE_ROSETTA)
        self.assertTrue(result.valid)
        self.assertEqual(result.architecture, 'arm64')
        self.assertEqual(result.command, ('/usr/bin/arch', '-arm64', path))
        self.assertEqual(run.call_args.args[0][:5], ('/usr/bin/arch', '-arm64', path, '-I', '-B'))

    def test_intel_only_python_reports_observed_execution_and_native_launch_failure(self):
        responses = [subprocess.CompletedProcess([], 1, '', 'Bad CPU type in executable'),
                     subprocess.CompletedProcess([], 0, self.probe_reply('x86_64'), '')]
        with patch('bootstrap._result', side_effect=responses):
            result = bootstrap.probe_python('/intel/python3.12', APPLE_ROSETTA)
        self.assertFalse(result.valid)
        self.assertEqual(result.version, '3.12.16')
        self.assertEqual(result.architecture, 'x86_64')
        self.assertIn('Bad CPU type', result.error)

    def test_unsupported_version_and_wrong_executed_architecture_are_rejected(self):
        for architecture, version, message in [('arm64', '3.14.4', '3.10–3.12'), ('x86_64', '3.12.16', 'native arm64')]:
            with self.subTest(version=version, architecture=architecture), patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 0, self.probe_reply(architecture, version), '')):
                result = bootstrap.probe_python('/candidate/python', APPLE_ROSETTA)
                self.assertFalse(result.valid)
                self.assertIn(message, result.error)

    def test_unavailable_interpreter_is_a_diagnostic_not_a_fallback(self):
        with patch('bootstrap._result', side_effect=FileNotFoundError('No such file: explicit Python')):
            result = bootstrap.probe_python('/missing/python', APPLE_ROSETTA)
        self.assertFalse(result.valid)
        self.assertIn('No such file', result.error)

    def test_malformed_interpreter_metadata_is_rejected_diagnostically(self):
        for output in ['null', '[]', '{"architecture":null}']:
            with self.subTest(output=output), patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 0, output, '')):
                result = bootstrap.probe_python('/not-python', APPLE_ROSETTA)
                self.assertFalse(result.valid)
                self.assertIn('invalid inspection metadata', result.error)

    def test_venv_execution_path_is_not_resolved_to_the_base_python(self):
        with tempfile.TemporaryDirectory(prefix='Omni Reader ') as temp:
            path = Path(temp) / 'bin/python'
            path.parent.mkdir()
            path.symlink_to(sys.executable)
            reply = json.loads(self.probe_reply())
            reply['prefix'] = temp
            with patch('bootstrap._result', return_value=subprocess.CompletedProcess([], 0, json.dumps(reply), '')):
                result = bootstrap.probe_python(path, APPLE_ROSETTA)
            self.assertEqual(result.path, str(path))
            self.assertTrue(result.is_venv)


class BootstrapFixture:
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='Omni Reader bootstrap ')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        (self.root / 'requirements.txt').write_text('fastapi==0.141.1\nuvicorn==0.52.1\nhttpx==0.28.1\n')

    def existing(self):
        path = self.root / '.venv/bin/python'
        path.parent.mkdir(parents=True)
        path.write_text('old environment remains intact')
        (self.root / '.venv/original-marker').write_bytes(b'preserve me')
        return path


class RestrictedMacBootstrapTests(BootstrapFixture, unittest.TestCase):
    """Exercise detection, real discovery/validation, and environment promotion together.

    Only OS subprocess replies are simulated: this Linux suite cannot execute
    Mach-O binaries or establish that the target Mac permits their launch.
    """

    def setUp(self):
        super().setUp()
        binaries = self.root / 'PATH with spaces'
        binaries.mkdir()
        self.intel = binaries / 'python3.12'
        self.intel.touch(); self.intel.chmod(0o755)
        uv_root = self.root / 'installed uv Python'
        self.native = uv_root / 'cpython-3.12.16-macos-aarch64-none/bin/python3'
        self.native.parent.mkdir(parents=True); self.native.touch()
        self.env = {'PATH': str(binaries), 'HOME': str(self.root / 'not-created-home'),
                    'UV_PYTHON_INSTALL_DIR': str(uv_root)}
        for setting in [patch('bootstrap.platform.system', return_value='Darwin'),
                        patch('bootstrap.platform.machine', return_value='x86_64'),
                        patch('bootstrap._sysctl_int', return_value=None),
                        patch('bootstrap.__file__', str(self.root / 'bootstrap.py')),
                        patch.dict(os.environ, self.env, clear=True),
                        patch('bootstrap._result', side_effect=self.result)]:
            setting.start()
            self.addCleanup(setting.stop)
        self.arm_available = True
        self.commands = []

    def result(self, command, **options):
        command = tuple(command)
        self.commands.append(command)
        forced_arm = command[:2] == ('/usr/bin/arch', '-arm64')
        path = Path(command[2] if forced_arm else command[0])
        if path == Path('/usr/bin/true'):
            return subprocess.CompletedProcess(command, 0 if self.arm_available else 1, '',
                                               '' if self.arm_available else 'Bad CPU type in executable')
        if bootstrap.PROBE not in command:
            # A dependency probe carries the expected versions after its script.
            return subprocess.CompletedProcess(command, 0, '[]', '')
        is_intel = path == self.intel or (path == self.root / '.venv/bin/python' and not (self.root / '.venv').is_symlink())
        if forced_arm and (is_intel or not self.arm_available):
            return subprocess.CompletedProcess(command, 1, '', 'Bad CPU type in executable')
        if not self.arm_available and not is_intel:
            return subprocess.CompletedProcess(command, 1, '', 'Bad CPU type in executable')
        version, architecture = ('3.12.11', 'x86_64') if is_intel else ('3.12.16', 'arm64')
        is_venv = path not in (self.intel, self.native)
        base = str(self.intel if is_intel else self.native)
        prefix = str(path.parent.parent) if is_venv else str(Path(base).parent.parent)
        details = {'version': version, 'versionInfo': [3, 12], 'architecture': architecture,
                   'system': 'Darwin', 'baseExecutable': base, 'prefix': prefix,
                   'basePrefix': str(Path(base).parent.parent), 'implementation': 'cpython'}
        return subprocess.CompletedProcess(command, 0, json.dumps(details), '')

    @staticmethod
    def install(command, **options):
        if 'venv' in command:
            (Path(command[-1]) / 'bin').mkdir()
            (Path(command[-1]) / 'bin/python').write_text('simulated arm64 venv')
        return subprocess.CompletedProcess(command, 0)

    def test_check_finds_installed_uv_after_denied_sysctls_without_mutation(self):
        for existing in (False, True):
            if existing:
                self.existing()
            before = snapshot(self.root)
            with self.subTest(existing_intel_venv=existing), patch('sys.stdout', new_callable=io.StringIO) as output:
                self.assertEqual(bootstrap.main(['--check']), 0)
            self.assertIn(f'Bootstrap selected: {self.native}: Python 3.12.16 arm64', output.getvalue())
            self.assertIn(f'Bootstrap action: {"migrate" if existing else "create"}; prepared ready: false', output.getvalue())
            self.assertIn('physical arm64; controller x86_64; Rosetta True', output.getvalue())
            self.assertEqual(snapshot(self.root), before)
            with patch('sys.stderr', new_callable=io.StringIO) as errors:
                self.assertEqual(bootstrap.main(['--resolve-json']), 1)
            self.assertIn('not prepared', errors.getvalue())
            self.assertEqual(snapshot(self.root), before)

    def test_fresh_native_bootstrap_then_prepared_bridge_resolution(self):
        self.prepare_and_resolve(preserve_old=False)

    def test_intel_venv_replacement_preserves_old_then_resolves_native_bridge(self):
        self.existing()
        self.prepare_and_resolve(preserve_old=True)

    def prepare_and_resolve(self, *, preserve_old):
        original = snapshot(self.root / '.venv') if preserve_old else None
        with patch('bootstrap.subprocess.run', side_effect=self.install) as install, \
                patch('bootstrap.subprocess.call', return_value=0) as bridge, \
                patch('sys.stdout', new_callable=io.StringIO):
            self.assertEqual(bootstrap.main([]), 0)
        for call in install.call_args_list:
            self.assertEqual(call.args[0][:2], ['/usr/bin/arch', '-arm64'])
        self.assertEqual(bridge.call_args.args[0][:3], ['/usr/bin/arch', '-arm64', str(self.root.resolve() / '.venv/bin/python')])
        self.assertTrue((self.root / '.venv').is_symlink())
        backups = list(self.root.glob('.venv-backup-*'))
        self.assertEqual(len(backups), int(preserve_old))
        if preserve_old:
            self.assertEqual(snapshot(backups[0]), original)
        before = snapshot(self.root)
        with patch('sys.stdout', new_callable=io.StringIO) as output, patch('bootstrap.subprocess.run') as install:
            self.assertEqual(bootstrap.main(['--resolve-json']), 0)
        resolved = json.loads(output.getvalue())
        self.assertEqual(resolved['command'], ['/usr/bin/arch', '-arm64', str(self.root / '.venv/bin/python')])
        self.assertEqual(resolved['action'], 'reuse')
        self.assertTrue(resolved['interpreter']['valid'])
        self.assertEqual(resolved['interpreter']['architecture'], 'arm64')
        install.assert_not_called()
        self.assertEqual(snapshot(self.root), before)

    def test_explicit_intel_override_stays_strict_despite_native_uv_availability(self):
        before = snapshot(self.root)
        with patch.dict(os.environ, {'CADENCE_PYTHON': str(self.intel)}), \
                patch('bootstrap.discover_candidates') as discover, patch('sys.stderr', new_callable=io.StringIO) as errors:
            self.assertEqual(bootstrap.main(['--check']), 1)
        discover.assert_not_called()
        self.assertIn('CADENCE_PYTHON was explicitly selected and is incompatible', errors.getvalue())
        self.assertIn('3.12.11 x86_64', errors.getvalue())
        self.assertIn('No fallback or installation was attempted', errors.getvalue())
        self.assertEqual(snapshot(self.root), before)

    def test_explicit_native_override_passes_after_denied_sysctls(self):
        before = snapshot(self.root)
        with patch.dict(os.environ, {'CADENCE_PYTHON': str(self.native)}), \
                patch('bootstrap.discover_candidates') as discover, patch('sys.stdout', new_callable=io.StringIO) as output:
            self.assertEqual(bootstrap.main(['--check']), 0)
        discover.assert_not_called()
        self.assertIn(f'Bootstrap selected: {self.native}: Python 3.12.16 arm64', output.getvalue())
        self.assertEqual(snapshot(self.root), before)

    def test_actual_intel_rejects_arm_launch_and_does_not_select_arm_environment(self):
        self.arm_available = False
        self.existing()
        before = snapshot(self.root)
        with patch('sys.stderr', new_callable=io.StringIO) as errors:
            self.assertEqual(bootstrap.main(['--check']), 1)
        self.assertIn('not Intel macOS', errors.getvalue())
        self.assertIn('No environment was changed', errors.getvalue())
        self.assertEqual(snapshot(self.root), before)


class BootstrapSelectionTests(BootstrapFixture, unittest.TestCase):
    def test_native_interpreter_with_incompatible_dependency_wheels_requires_fresh_environment(self):
        local = self.existing()
        original = snapshot(self.root)
        broken = 'fastapi import failed: ImportError: mach-o file, but is an incompatible architecture (have x86_64, need arm64)'
        with patch('bootstrap.probe_python', side_effect=[native_probe(local, venv=True), native_probe('/native/python3.12')]), \
                patch('bootstrap.dependency_error', return_value=broken), patch('bootstrap.discover_candidates') as discover:
            plan = bootstrap.select_plan(self.root, env={}, host=APPLE_ROSETTA)
        self.assertEqual(plan.action, 'migrate')
        self.assertFalse(plan.ready)
        self.assertEqual(plan.selected.path, '/native/python3.12')
        self.assertIn(broken, '\n'.join(plan.observations))
        self.assertEqual(snapshot(self.root), original)
        discover.assert_not_called()

    def test_fresh_selection_skips_intel_path_python_and_finds_installed_uv_native_31216(self):
        binaries = self.root / 'PATH with spaces'
        binaries.mkdir()
        intel = binaries / 'python3.12'
        intel.touch(); intel.chmod(0o755)
        uv_root = self.root / 'installed uv Python'
        native = uv_root / 'cpython-3.12.16-macos-aarch64-none/bin/python3'
        native.parent.mkdir(parents=True); native.touch()
        older = uv_root / 'cpython-3.12.9-macos-aarch64-none/bin/python3'
        older.parent.mkdir(parents=True); older.touch()
        env = {'PATH': str(binaries), 'HOME': str(self.root / 'home'), 'UV_PYTHON_INSTALL_DIR': str(uv_root)}
        before = snapshot(self.root)
        def probe(path, host):
            candidate = native_probe(path)
            return replace(candidate, valid=False, architecture='x86_64', error='requires native arm64') if str(path) == str(intel) else candidate
        with patch('bootstrap.probe_python', side_effect=probe) as probes, patch('bootstrap.subprocess.run') as external:
            plan = bootstrap.select_plan(self.root, env=env, host=APPLE_ROSETTA)
        self.assertEqual(plan.selected.path, str(native))
        self.assertEqual(plan.action, 'create')
        self.assertFalse(plan.ready)
        self.assertEqual(len(probes.call_args_list), 2)
        external.assert_not_called()  # Discovery never invokes uv, installs, or creates a cache.
        self.assertEqual(snapshot(self.root), before)

    def test_existing_native_env_is_reused_without_discovering_or_changing_interpreters(self):
        local = self.existing()
        with patch('bootstrap.probe_python', return_value=native_probe(local, venv=True)), \
                patch('bootstrap.dependency_error', return_value=None), patch('bootstrap.discover_candidates') as discover:
            plan = bootstrap.select_plan(self.root, host=APPLE_ROSETTA)
        self.assertEqual(plan.action, 'reuse')
        self.assertTrue(plan.ready)
        discover.assert_not_called()

    def test_existing_python_without_venv_is_not_mistaken_for_an_isolated_environment(self):
        local = self.existing()
        with patch('bootstrap.probe_python', side_effect=[native_probe(local), native_probe('/native/python3.12')]), \
                patch('bootstrap.discover_candidates', return_value=['/native/python3.12']), patch('bootstrap.dependency_error') as dependencies:
            plan = bootstrap.select_plan(self.root, host=APPLE_ROSETTA)
        self.assertEqual(plan.action, 'migrate')
        self.assertFalse(plan.ready)
        dependencies.assert_not_called()

    def test_no_supported_native_candidate_retains_every_observed_failure(self):
        unsupported = replace(native_probe('/unsupported/python3'), valid=False, version='3.14.4', error='Python 3.10–3.12 required')
        intel = replace(native_probe('/intel/python3.12'), valid=False, architecture='x86_64', error='requires native arm64')
        before = snapshot(self.root)
        with patch('bootstrap.discover_candidates', return_value=[unsupported.path, intel.path]), patch('bootstrap.probe_python', side_effect=[unsupported, intel]):
            with self.assertRaises(bootstrap.BootstrapError) as raised:
                bootstrap.select_plan(self.root, host=APPLE_ROSETTA)
        self.assertIn('3.14.4', str(raised.exception))
        self.assertIn('x86_64', str(raised.exception))
        self.assertEqual(snapshot(self.root), before)

    def test_existing_intel_env_gets_a_read_only_migration_plan_not_ready(self):
        local = self.existing()
        before = snapshot(self.root)
        bad = replace(native_probe(local, venv=True), valid=False, architecture='x86_64', error='requires native arm64')
        with patch('bootstrap.probe_python', side_effect=[bad, native_probe('/native/python3.12')]), \
                patch('bootstrap.discover_candidates', return_value=['/native/python3.12']), patch('sys.stdout', new_callable=io.StringIO) as output:
            plan = bootstrap.select_plan(self.root, host=APPLE_ROSETTA)
            bootstrap.report(plan, check_only=True)
        self.assertEqual(plan.action, 'migrate')
        self.assertFalse(plan.ready)
        self.assertIn('x86_64', output.getvalue())
        self.assertIn('prepared ready: false', output.getvalue())
        self.assertEqual(snapshot(self.root), before)

    def test_unavailable_or_unsupported_existing_env_is_retained_for_native_migration(self):
        local = self.existing()
        before = snapshot(self.root)
        for version, error in [('3.14.4', 'Python 3.10–3.12 required'), ('', 'No such file: broken Python symlink')]:
            bad = replace(native_probe(local, venv=True), valid=False, version=version, error=error)
            with self.subTest(error=error), patch('bootstrap.probe_python', side_effect=[bad, native_probe('/native/python3.12')]), \
                    patch('bootstrap.discover_candidates', return_value=['/native/python3.12']):
                plan = bootstrap.select_plan(self.root, host=APPLE_ROSETTA)
            self.assertEqual(plan.action, 'migrate')
            self.assertFalse(plan.ready)
            self.assertIn(error, plan.observations[0])
            self.assertEqual(snapshot(self.root), before)

    def test_explicit_invalid_override_fails_without_fallback_even_when_native_env_exists(self):
        local = self.existing()
        for error in ['Python 3.14.4 is unsupported', 'executes as x86_64', 'No such file']:
            with self.subTest(error=error), patch('bootstrap.probe_python', side_effect=[native_probe(local, venv=True), replace(native_probe('/explicit Python'), valid=False, error=error)]), \
                    patch('bootstrap.discover_candidates') as discover:
                with self.assertRaisesRegex(bootstrap.BootstrapError, 'CADENCE_PYTHON.*incompatible'):
                    bootstrap.select_plan(self.root, env={'CADENCE_PYTHON': '/explicit Python'}, host=APPLE_ROSETTA)
                discover.assert_not_called()

    def test_override_selects_exact_native_seed_and_requires_migration_of_other_base(self):
        local = self.existing()
        override = '/native Python 3.12/bin/python3.12'
        with patch('bootstrap.probe_python', side_effect=[native_probe(local, base='/other/python3.12', venv=True), native_probe(override, base=override)]):
            plan = bootstrap.select_plan(self.root, env={'CADENCE_PYTHON': override}, host=APPLE_ROSETTA)
        self.assertEqual(plan.selected.path, override)
        self.assertEqual(plan.action, 'migrate')

    def test_explicit_ready_external_env_is_validated_and_never_installed_into(self):
        self.existing()
        before = snapshot(self.root)
        external = native_probe('/external Environment/bin/python', venv=True)
        with patch('bootstrap.probe_python', side_effect=[native_probe('/local/bin/python', venv=True), external]), \
                patch('bootstrap.dependency_error', return_value=None), patch('bootstrap.subprocess.run') as run:
            plan = bootstrap.select_plan(self.root, env={'CADENCE_PYTHON': external.path}, host=APPLE_ROSETTA)
            selected = bootstrap.prepare_environment(plan, self.root)
        self.assertEqual(plan.action, 'external')
        self.assertEqual(selected.path, external.path)
        run.assert_not_called()
        self.assertEqual(snapshot(self.root), before)

    def test_unprepared_external_env_is_rejected_without_mutation(self):
        external = native_probe('/external Environment/bin/python', venv=True)
        before = snapshot(self.root)
        with patch('bootstrap.probe_python', return_value=external), patch('bootstrap.dependency_error', return_value='httpx not installed'):
            with self.assertRaisesRegex(bootstrap.BootstrapError, 'external virtualenv.*not prepared'):
                bootstrap.select_plan(self.root, env={'CADENCE_PYTHON': external.path}, host=APPLE_ROSETTA)
        self.assertEqual(snapshot(self.root), before)


class BootstrapMigrationTests(BootstrapFixture, unittest.TestCase):
    def plan(self):
        local = self.existing()
        old = replace(native_probe(local, venv=True), valid=False, architecture='x86_64', error='Intel-only')
        return bootstrap.BootstrapPlan(APPLE_ROSETTA, native_probe('/native Python/bin/python3.12'), old, 'migrate', 'not prepared', [])

    @staticmethod
    def fake_venv(command, **options):
        if 'venv' in command:
            target = Path(command[-1])
            (target / 'bin').mkdir()
            (target / 'bin/python').write_text('new arm64 environment')
        return subprocess.CompletedProcess(command, 0)

    def is_active_probe(self, path):
        # Canonicalizing the owned root must not resolve bin/python out of its
        # virtualenv. Accept either spelling of the root in this test double.
        return Path(path) in (self.root / '.venv/bin/python', self.root.resolve() / '.venv/bin/python')

    def test_successful_migration_preserves_old_venv_and_keeps_new_shebang_target_stable(self):
        plan = self.plan()
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv) as run, \
                patch('bootstrap.probe_python', side_effect=lambda path, host: native_probe(path, venv=True)), \
                patch('bootstrap.dependency_error', return_value=None), patch.dict(os.environ, {'PIP_TARGET': '/must-not-change', 'PYTHONPATH': '/wrong imports'}):
            selected = bootstrap.prepare_environment(plan, self.root)
        self.assertTrue((self.root / '.venv').is_symlink())
        self.assertTrue(selected.valid)
        backups = list(self.root.glob('.venv-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / 'original-marker').read_bytes(), b'preserve me')
        target = (self.root / '.venv').resolve()
        self.assertTrue(target.is_dir())
        self.assertEqual(Path(run.call_args_list[0].args[0][-1]), target)
        self.assertEqual(run.call_args_list[1].args[0][:2], ['/usr/bin/arch', '-arm64'])
        for call in run.call_args_list:
            self.assertNotIn('PIP_TARGET', call.kwargs['env'])
            self.assertNotIn('PYTHONPATH', call.kwargs['env'])
            self.assertEqual(call.kwargs['env']['PIP_CONFIG_FILE'], os.devnull)

    def test_failed_dependency_install_preserves_original_and_removes_only_new_staging_env(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        def failed(command, **options):
            if 'pip' in command:
                raise subprocess.CalledProcessError(23, command)
            return self.fake_venv(command, **options)
        with patch('bootstrap.subprocess.run', side_effect=failed), patch('bootstrap.probe_python', side_effect=lambda path, host: native_probe(path, venv=True)):
            with self.assertRaises(subprocess.CalledProcessError):
                bootstrap.prepare_environment(plan, self.root)
        self.assertEqual(snapshot(self.root / '.venv'), original)
        self.assertFalse((self.root / '.venv').is_symlink())
        self.assertEqual(list(self.root.glob('.venv-backup-*')), [])
        self.assertEqual([path.name for path in (self.root / '.cadence-environments').iterdir()], ['bootstrap.lock'])

    def test_failed_native_dependency_import_preserves_original_after_successful_pip(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), \
                patch('bootstrap.probe_python', side_effect=lambda path, host: native_probe(path, venv=True)), \
                patch('bootstrap.dependency_error', return_value='fastapi import failed: ImportError: incompatible architecture'):
            with self.assertRaisesRegex(bootstrap.BootstrapError, 'Dependency verification failed.*incompatible architecture'):
                bootstrap.prepare_environment(plan, self.root)
        self.assertEqual(snapshot(self.root / '.venv'), original)
        self.assertFalse((self.root / '.venv').is_symlink())
        self.assertEqual(list(self.root.glob('.venv-backup-*')), [])
        self.assertEqual([path.name for path in (self.root / '.cadence-environments').iterdir()], ['bootstrap.lock'])

    def test_failed_promotion_restores_original_without_clobbering_it(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), \
                patch('bootstrap.probe_python', side_effect=lambda path, host: native_probe(path, venv=True)), \
                patch('bootstrap.dependency_error', return_value=None), patch('bootstrap.os.replace', side_effect=OSError('controlled promotion failure')):
            with self.assertRaisesRegex(OSError, 'controlled promotion failure'):
                bootstrap.prepare_environment(plan, self.root)
        self.assertEqual(snapshot(self.root / '.venv'), original)
        self.assertFalse((self.root / '.venv').is_symlink())
        self.assertEqual(list(self.root.glob('.venv-backup-*')), [])

    def test_failed_post_promotion_probe_restores_original_environment(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        def probe(path, host):
            candidate = native_probe(path, venv=True)
            return replace(candidate, valid=False, error='controlled activated interpreter failure') if self.is_active_probe(path) else candidate
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), patch('bootstrap.probe_python', side_effect=probe), patch('bootstrap.dependency_error', return_value=None):
            with self.assertRaisesRegex(bootstrap.BootstrapError, 'Activated environment failed'):
                bootstrap.prepare_environment(plan, self.root)
        self.assertEqual(snapshot(self.root / '.venv'), original)
        self.assertFalse((self.root / '.venv').is_symlink())
        self.assertEqual(list(self.root.glob('.venv-backup-*')), [])

    def test_interrupted_post_promotion_probe_restores_original_and_preserves_interrupt(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        interruption = KeyboardInterrupt('controlled post-promotion interruption')
        def probe(path, host):
            if self.is_active_probe(path):
                self.assertTrue((self.root / '.venv').is_symlink())
                raise interruption
            return native_probe(path, venv=True)
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), patch('bootstrap.probe_python', side_effect=probe), patch('bootstrap.dependency_error', return_value=None):
            with self.assertRaises(KeyboardInterrupt) as raised:
                bootstrap.prepare_environment(plan, self.root)
        self.assertIs(raised.exception, interruption)
        self.assertEqual(snapshot(self.root / '.venv'), original)
        self.assertFalse((self.root / '.venv').is_symlink())
        self.assertEqual(list(self.root.glob('.venv-backup-*')), [])
        self.assertEqual([path.name for path in (self.root / '.cadence-environments').iterdir()], ['bootstrap.lock'])

    def test_activation_rollback_preserves_an_unexpected_replacement_and_original_failure(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        external = self.root / 'unrelated environment'
        external.mkdir()
        (external / 'keep').write_text('unrelated data')
        interruption = KeyboardInterrupt('controlled replaced-link interruption')
        def probe(path, host):
            if self.is_active_probe(path):
                (self.root / '.venv').unlink()
                (self.root / '.venv').symlink_to(external, target_is_directory=True)
                raise interruption
            return native_probe(path, venv=True)
        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), patch('bootstrap.probe_python', side_effect=probe), \
                patch('bootstrap.dependency_error', return_value=None), patch('sys.stderr', new_callable=io.StringIO) as errors:
            with self.assertRaises(KeyboardInterrupt) as raised:
                bootstrap.prepare_environment(plan, self.root)
        self.assertIs(raised.exception, interruption)
        self.assertEqual((self.root / '.venv').resolve(), external.resolve())
        self.assertEqual((external / 'keep').read_text(), 'unrelated data')
        backups = list(self.root.glob('.venv-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(snapshot(backups[0]), original)
        self.assertIn('unexpected .venv path prevents rollback', errors.getvalue())

    def test_failed_rollback_keeps_selected_stage_and_original_backup(self):
        plan = self.plan()
        original = snapshot(self.root / '.venv')
        unlink = Path.unlink

        def probe(path, host):
            if self.is_active_probe(path):
                raise bootstrap.BootstrapError('controlled activated interpreter failure')
            return native_probe(path, venv=True)

        def denied_unlink(path, *args, **options):
            if path.name == '.venv':
                raise PermissionError('controlled rollback unlink denial')
            return unlink(path, *args, **options)

        with patch('bootstrap.subprocess.run', side_effect=self.fake_venv), patch('bootstrap.probe_python', side_effect=probe), \
                patch('bootstrap.dependency_error', return_value=None), patch.object(Path, 'unlink', new=denied_unlink), \
                patch('sys.stderr', new_callable=io.StringIO) as errors:
            with self.assertRaisesRegex(bootstrap.BootstrapError, 'controlled activated interpreter failure'):
                bootstrap.prepare_environment(plan, self.root)
        active = self.root / '.venv'
        self.assertTrue(active.is_symlink())
        self.assertEqual((active / 'bin/python').read_text(), 'new arm64 environment')
        self.assertTrue(active.resolve().is_relative_to(self.root.resolve() / '.cadence-environments'))
        backups = list(self.root.glob('.venv-backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(snapshot(backups[0]), original)
        self.assertIn('controlled rollback unlink denial', errors.getvalue())


class BootstrapAliasedRootMigrationTests(BootstrapMigrationTests):
    """Run migration outcomes through a real symlink, including on Linux.

    macOS TMPDIR commonly names /var while realpath names /private/var. An
    explicit alias makes that mismatch reproducible without needing that OS.
    """

    def setUp(self):
        super().setUp()
        physical = self.root / 'private var'
        physical.mkdir()
        (self.root / 'requirements.txt').rename(physical / 'requirements.txt')
        alias = self.root / 'var'
        alias.symlink_to(physical, target_is_directory=True)
        self.root = alias
        self.assertNotEqual(self.root.absolute(), self.root.resolve())


class BootstrapDependencyTests(unittest.TestCase):
    def test_exact_version_still_requires_successful_import_and_does_not_write_bytecode(self):
        with tempfile.TemporaryDirectory(prefix='Omni Reader dependency ') as temp:
            root = Path(temp)
            env = root / 'test env'
            subprocess.run([sys.executable, '-B', '-m', 'venv', '--without-pip', str(env)], check=True)
            site = next((env / 'lib').glob('python*/site-packages'))
            package = site / 'brokenwheel.py'
            package.write_text("raise ImportError('controlled incompatible architecture')\n")
            metadata = site / 'brokenwheel-1.0.dist-info'
            metadata.mkdir()
            (metadata / 'METADATA').write_text('Metadata-Version: 2.1\nName: brokenwheel\nVersion: 1.0\n')
            (root / 'requirements.txt').write_text('brokenwheel==1.0\n')
            interpreter = bootstrap.probe_python(env / 'bin/python')
            self.assertTrue(interpreter.valid, interpreter.error)
            before = snapshot(root)
            error = bootstrap.dependency_error(interpreter, root)
            self.assertIn('brokenwheel import failed: ImportError: controlled incompatible architecture', error)
            self.assertEqual(snapshot(root), before)
            package.write_text('AVAILABLE=True\n')
            before = snapshot(root)
            self.assertIsNone(bootstrap.dependency_error(interpreter, root))
            self.assertEqual(snapshot(root), before)


class BootstrapLauncherTests(unittest.TestCase):
    def test_check_and_development_resolution_are_strictly_read_only(self):
        if not (3, 10) <= sys.version_info[:2] < (3, 13):
            self.skipTest('A supported real test interpreter is required.')
        with tempfile.TemporaryDirectory(prefix='Omni Reader launcher ') as temp:
            root = Path(temp)
            for name in ('start-mac.command', 'bootstrap.py', 'requirements.txt'):
                shutil.copyfile(HERE / name, root / name)
            binary = root / 'path'; binary.mkdir()
            (binary / 'dirname').symlink_to(shutil.which('dirname'))
            (binary / 'python3.12').symlink_to(sys.executable)
            env = {**os.environ, 'PATH': str(binary), 'HOME': str(root / 'not-created-home')}
            env.pop('CADENCE_PYTHON', None)
            before = snapshot(root)
            check = subprocess.run(['/bin/bash', str(root / 'start-mac.command'), '--check'], env=env, capture_output=True, text=True)
            self.assertEqual(check.returncode, 0, check.stderr)
            self.assertIn('prepared ready: false', check.stdout)
            self.assertIn('physical', check.stdout)
            self.assertEqual(snapshot(root), before)
            bridge = subprocess.run(['/bin/bash', str(root / 'start-mac.command'), '--resolve-json'], env=env, capture_output=True, text=True)
            self.assertEqual(bridge.returncode, 1)
            self.assertIn('not prepared', bridge.stderr)
            self.assertEqual(snapshot(root), before)
            env['CADENCE_PYTHON'] = str(root / 'missing Python/bin/python')
            override = subprocess.run(['/bin/bash', str(root / 'start-mac.command'), '--check'], env=env, capture_output=True, text=True)
            self.assertEqual(override.returncode, 1)
            self.assertIn('CADENCE_PYTHON', override.stderr)
            self.assertIn('No fallback', override.stderr)
            self.assertEqual(snapshot(root), before)


if __name__ == '__main__':
    unittest.main()
