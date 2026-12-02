"""Ownership, fail-closed observation and real group cleanup regressions."""
import errno
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import owned_process
from model_manager import ManagerError
from native_runtime import ProcessChannel, run_install_command
from process_test_support import require_process_control


def denied_ps():
    return PermissionError(errno.EPERM, 'Operation not permitted', 'ps')


def unlaunched_owner_fixture(pid):
    process = object.__new__(owned_process.OwnedProcess)
    process._lock = threading.RLock()
    process._closed, process._anchor_lost, process._failure = False, False, None
    process._controller, process._pid = os.getpid(), pid
    process._popen = SimpleNamespace(pid=pid, returncode=None)
    return process


class ProcessObservationTests(unittest.TestCase):
    def test_denied_ps_reports_errno_and_cannot_be_interpreted_as_an_empty_group(self):
        with patch('owned_process.subprocess.check_output', side_effect=denied_ps()):
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.live_group_members(123456)
        self.assertEqual(caught.exception.code, 'PROCESS_OBSERVATION_UNAVAILABLE')
        self.assertIn('PermissionError', str(caught.exception))
        self.assertIn('errno 1', str(caught.exception))
        self.assertIn('cleanup cannot be verified', str(caught.exception))

    def test_denied_ps_prevents_even_the_probe_and_selected_command_from_starting(self):
        with patch('owned_process.subprocess.check_output', side_effect=denied_ps()), \
                patch('owned_process.subprocess.Popen') as launch, patch('owned_process.os.killpg') as signal_group:
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.start_owned(['/a/selected/heavy/model'])
        self.assertEqual(caught.exception.code, 'PROCESS_OBSERVATION_UNAVAILABLE')
        launch.assert_not_called()
        signal_group.assert_not_called()

    def test_native_channel_and_installer_expose_process_control_failure_without_starting(self):
        actions = [
            lambda: ProcessChannel(['/a/selected/heavy/model'], os.environ.copy()),
            lambda: run_install_command(['/an/isolated/dependency/install'], os.environ.copy(), threading.Event(), lambda _: None),
        ]
        for index, action in enumerate(actions):
            with self.subTest(entry=index), patch('owned_process.subprocess.check_output', side_effect=denied_ps()), \
                    patch('owned_process.subprocess.Popen') as launch:
                with self.assertRaises(ManagerError) as caught:
                    action()
                self.assertEqual(caught.exception.code, 'PROCESS_OBSERVATION_UNAVAILABLE')
                self.assertEqual(caught.exception.phase, 'process-control')
                self.assertEqual(caught.exception.component, 'process-owner')
                launch.assert_not_called()

    def test_empty_incomplete_duplicate_and_malformed_process_tables_are_rejected(self):
        controller = f'{os.getpid()} {os.getppid()} {os.getpgrp()} S 1234\n'
        for output in ['', '\n', 'not a process table', controller * 2,
                       controller + '123 1 123 S unknown\n',
                       f'{os.getpid()} {os.getppid()} {os.getpgrp() + 1} S 0\n']:
            with self.subTest(output=output), patch('owned_process.subprocess.check_output', return_value=output):
                with self.assertRaises(owned_process.ProcessControlError) as caught:
                    owned_process.observe_processes()
                self.assertEqual(caught.exception.code, 'PROCESS_OBSERVATION_UNAVAILABLE')

    def test_nondefault_sigchld_rejects_start_before_process_observation_or_launch(self):
        for disposition in (signal.SIG_IGN, lambda *_: None):
            with self.subTest(disposition=disposition), patch('owned_process.signal.getsignal', return_value=disposition), \
                    patch('owned_process.subprocess.check_output') as observe, patch('owned_process.subprocess.Popen') as launch:
                with self.assertRaises(owned_process.ProcessControlError) as caught:
                    owned_process.start_owned(['/a/selected/heavy/model'])
                self.assertEqual(caught.exception.code, 'PROCESS_CONTROL_UNAVAILABLE')
                self.assertIn('SIGCHLD', str(caught.exception))
                observe.assert_not_called()
                launch.assert_not_called()

    def test_a_pid_and_legacy_marker_cannot_adopt_an_unknown_group(self):
        process = SimpleNamespace(pid=os.getpid() + 1, _cadence_owned_group=os.getpid() + 1)
        with patch('owned_process.os.killpg') as signal_group, patch('owned_process.observe_processes') as observe:
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.stop_owned(process)
        self.assertEqual(caught.exception.code, 'PROCESS_OWNERSHIP_UNAVAILABLE')
        signal_group.assert_not_called()
        observe.assert_not_called()

    def test_esrch_does_not_authorize_a_missing_reparented_or_different_group_leader(self):
        # No real child is launched for these deliberately contradictory kernel
        # observations. The fixture cannot become permission to signal any PID.
        pid = os.getpid() + 100000
        for rows in [[],
                     [owned_process.ProcessRow(pid, os.getpid() + 1, pid, 'Z', 0)],
                     [owned_process.ProcessRow(pid, os.getpid(), pid + 1, 'Z', 0)],
                     [owned_process.ProcessRow(pid, os.getpid(), pid, 'S', 0)]]:
            process = unlaunched_owner_fixture(pid)
            with self.subTest(rows=rows), patch('owned_process.os.getpgid', side_effect=ProcessLookupError(errno.ESRCH, 'No such process')), \
                    patch('owned_process.observe_processes', return_value=rows), patch('owned_process.os.killpg') as signals:
                with self.assertRaises(owned_process.ProcessControlError) as caught:
                    owned_process.stop_owned(process)
                self.assertEqual(caught.exception.code, 'PROCESS_OWNERSHIP_LOST')
                signals.assert_not_called()

    def test_a_contradictory_group_observation_permanently_rejects_later_pid_reuse(self):
        pid = os.getpid() + 100000
        valid = owned_process.ProcessRow(pid, os.getpid(), pid, 'S', 12)
        for rows in [[], [owned_process.ProcessRow(pid, os.getpid() + 1, pid, 'S', 12)],
                     [owned_process.ProcessRow(pid, os.getpid(), pid + 1, 'S', 12)]]:
            process = unlaunched_owner_fixture(pid)
            with self.subTest(rows=rows), patch('owned_process.os.getpgid', return_value=pid), \
                    patch('owned_process.os.getsid', return_value=pid), patch('owned_process.os.killpg') as signals:
                with patch('owned_process.observe_processes', return_value=rows):
                    with self.assertRaises(owned_process.ProcessControlError) as caught:
                        owned_process.stop_owned(process)
                    self.assertEqual(caught.exception.code, 'PROCESS_OWNERSHIP_LOST')
                # A subsequently matching number is not a new ownership grant.
                with patch('owned_process.observe_processes', return_value=[valid]):
                    with self.assertRaises(owned_process.ProcessControlError) as retry:
                        owned_process.stop_owned(process)
                    self.assertEqual(retry.exception.code, 'PROCESS_OWNERSHIP_LOST')
                signals.assert_not_called()


class RealOwnedProcessTests(unittest.TestCase):
    def setUp(self):
        require_process_control(self)

    def start(self, script='import time; time.sleep(60)', **options):
        settings = {'stdin': subprocess.DEVNULL, 'stdout': subprocess.DEVNULL, 'stderr': subprocess.DEVNULL,
                    **options}
        process = owned_process.start_owned([sys.executable, '-I', '-B', '-c', script],
                                            **settings)
        def cleanup():
            owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
            for pipe in (process.stdin, process.stdout, process.stderr):
                if pipe:
                    pipe.close()
        self.addCleanup(cleanup)
        return process

    def wait_for_zombie(self, process):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            row = next((row for row in owned_process.observe_processes() if row.pid == process.pid), None)
            if row is not None and row.state.startswith('Z'):
                return row
            time.sleep(.02)
        self.fail('Owned leader did not become an observable, unreaped zombie.')

    def test_exited_leader_is_retained_until_group_cleanup_then_reaped_with_original_status(self):
        process = self.start('import sys; sys.exit(23)')
        row = self.wait_for_zombie(process)
        self.assertEqual(row.ppid, os.getpid())
        self.assertEqual(row.pgid, process.pid)
        self.assertIsNone(process.returncode)
        owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
        self.assertEqual(process.returncode, 23)
        self.assertEqual(process.wait(timeout=.1), 23)
        with self.assertRaises(ChildProcessError):
            os.waitpid(process.pid, os.WNOHANG)

    def test_repeated_stop_never_observes_or_signals_a_number_after_ownership_is_released(self):
        process = self.start()
        owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
        with patch('owned_process.os.killpg') as signal_group, patch('owned_process.observe_processes') as observe:
            owned_process.stop_owned(process)
            owned_process.stop_owned(process)
            self.assertIsNotNone(process.poll())
        signal_group.assert_not_called()
        observe.assert_not_called()

    def test_pid_cannot_be_reassigned_to_another_process_group(self):
        process = self.start()
        original = process.pid
        with self.assertRaises(AttributeError):
            process.pid = os.getpgrp()
        self.assertEqual(process.pid, original)
        owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)

    def test_darwin_style_esrch_for_an_observed_unreaped_zombie_still_allows_verified_reaping(self):
        for lookup in ('getpgid', 'getsid'):
            with self.subTest(lookup=lookup):
                process = self.start('import sys; sys.exit(17)')
                self.wait_for_zombie(process)
                with patch(f'owned_process.os.{lookup}', side_effect=ProcessLookupError(errno.ESRCH, 'No such process')), \
                        patch('owned_process.os.killpg') as signals:
                    owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
                signals.assert_not_called()
                self.assertEqual(process.returncode, 17)

    def test_esrch_with_ps_denied_cannot_authorize_even_the_original_numeric_group(self):
        process = self.start('import sys; sys.exit(17)')
        self.wait_for_zombie(process)
        with patch('owned_process.os.getpgid', side_effect=ProcessLookupError(errno.ESRCH, 'No such process')), \
                patch('owned_process.subprocess.check_output', side_effect=denied_ps()), \
                patch('owned_process.os.killpg') as signals:
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.stop_owned(process, grace_seconds=.05, kill_seconds=.05)
            self.assertEqual(caught.exception.code, 'PROCESS_CLEANUP_UNVERIFIED')
            self.assertIn('Cancellation is not confirmed', str(caught.exception))
            self.assertIsNone(process.returncode)
            signals.assert_not_called()
        owned_process.recover_process_control()
        self.assertEqual(process.returncode, 17)

    def test_denied_signal_after_last_member_exits_requires_fresh_empty_group_observation(self):
        process = owned_process.start_owned([sys.executable, '-I', '-B', '-c',
                                             'import sys; sys.stdin.readline(); sys.exit(17)'],
                                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                            stderr=subprocess.DEVNULL, text=True)
        self.addCleanup(lambda: owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5))
        group = process._group
        released = False
        def exit_after_snapshot():
            nonlocal released
            snapshot = group()
            if not released:
                self.assertIn(process.pid, snapshot[1])
                released = True
                process.stdin.write('exit\n')
                process.stdin.flush()
                self.wait_for_zombie(process)
            return snapshot
        try:
            with patch.object(process, '_group', side_effect=exit_after_snapshot), \
                    patch('owned_process.os.killpg', side_effect=PermissionError(errno.EPERM, 'Operation not permitted')) as signals:
                owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
            self.assertEqual(signals.call_count, 1)
            self.assertEqual(process.returncode, 17)
        finally:
            process.stdin.close()

    def test_denied_signal_while_group_is_live_is_unverified_and_recovery_remains_required(self):
        process = self.start()
        with patch('owned_process.os.killpg', side_effect=PermissionError(errno.EPERM, 'Operation not permitted')):
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.stop_owned(process, grace_seconds=.1, kill_seconds=.5)
        self.assertEqual(caught.exception.code, 'PROCESS_CLEANUP_UNVERIFIED')
        self.assertIsNone(process.returncode)
        self.assertIn(process.pid, owned_process.live_group_members(process.pid))
        owned_process.recover_process_control()
        self.assertIsNotNone(process.returncode)

    def test_denied_ps_during_stop_signals_only_pinned_group_but_requires_explicit_verified_recovery(self):
        # Keep the leader alive after TERM: Darwin may reject getpgid/getsid
        # for zombies, so a lost ps query must not justify a later group signal.
        process = self.start('import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); '
                             'print("term-ignored",flush=True); time.sleep(60)',
                             stdout=subprocess.PIPE, text=True)
        self.assertTrue(select.select([process.stdout], [], [], 3)[0], 'Child did not confirm its TERM handler.')
        self.assertEqual(process.stdout.readline().strip(), 'term-ignored')
        signal_group = os.killpg
        with patch('owned_process.subprocess.check_output', side_effect=denied_ps()), \
                patch('owned_process.os.killpg', wraps=signal_group) as signals:
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.stop_owned(process, grace_seconds=.05, kill_seconds=.05)
            self.assertEqual(caught.exception.code, 'PROCESS_CLEANUP_UNVERIFIED')
            self.assertIn('Cancellation is not confirmed', str(caught.exception))
            self.assertEqual([call.args for call in signals.call_args_list],
                             [(process.pid, signal.SIGTERM), (process.pid, signal.SIGKILL)])
            self.assertIsNone(process.returncode)
            with patch('owned_process.subprocess.Popen') as launch:
                with self.assertRaises(owned_process.ProcessControlError) as blocked:
                    owned_process.start_owned(['/no/heavy/work/while/cleanup/is/unverified'])
                self.assertEqual(blocked.exception.code, 'PROCESS_CLEANUP_UNVERIFIED')
                launch.assert_not_called()
        self.wait_for_zombie(process)
        # Observation alone is not completion; retry performs and verifies cleanup.
        self.assertIsNone(process.returncode)
        owned_process.recover_process_control()
        self.assertIn(process.returncode, (-signal.SIGTERM, -signal.SIGKILL))
        self.assertEqual(owned_process.live_group_members(process.pid), [])

    def test_denied_session_identity_prevents_group_signals_until_identity_can_be_checked(self):
        process = self.start()
        with patch('owned_process.os.getpgid', side_effect=PermissionError(errno.EPERM, 'Operation not permitted')), \
                patch('owned_process.os.killpg') as signals:
            with self.assertRaises(owned_process.ProcessControlError) as caught:
                owned_process.stop_owned(process, grace_seconds=.05, kill_seconds=.05)
        self.assertEqual(caught.exception.code, 'PROCESS_OWNERSHIP_UNAVAILABLE')
        signals.assert_not_called()
        self.assertIn(process.pid, owned_process.live_group_members(process.pid))
        owned_process.recover_process_control()
        self.assertIsNotNone(process.returncode)


if __name__ == '__main__':
    unittest.main()
