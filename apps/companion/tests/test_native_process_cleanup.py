"""Actual owned subprocess groups; unrelated processes must remain untouched."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_manager import ManagerError
from native_runtime import ProcessChannel, live_group_members, stop_process
from owned_process import observe_processes
from process_test_support import require_process_control


class NativeProcessCleanupTests(unittest.TestCase):
    def setUp(self):
        require_process_control(self)

    def descendant_group(self, path, *, exit_leader):
        ready = path.with_name(path.name + '-child-ready')
        child = ('import signal,time; from pathlib import Path; signal.signal(signal.SIGTERM,signal.SIG_IGN); '
                 f'Path({str(ready)!r}).touch(); time.sleep(60)')
        script = (
            'import subprocess,sys,time; from pathlib import Path; '
            f'child=subprocess.Popen([sys.executable,"-c",{child!r}]); '
            f'Path({str(path)!r}).write_text(str(child.pid)); '
            + ('sys.exit(0)' if exit_leader else 'time.sleep(60)')
        )
        channel = ProcessChannel([sys.executable, '-c', script], os.environ.copy())
        self.addCleanup(channel.close)
        deadline = time.monotonic() + 3
        while not (path.exists() and ready.exists()) and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertTrue(path.exists())
        self.assertTrue(ready.exists())
        return channel, int(path.read_text())

    def test_exited_leader_does_not_leave_its_live_descendant_behind(self):
        with tempfile.TemporaryDirectory() as temp:
            channel, child = self.descendant_group(Path(temp) / 'pid', exit_leader=True)
            try:
                # wait()/poll() now include group cleanup. Observe the retained
                # zombie without consuming its identity or signalling the child.
                leader = None
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    leader = next((row for row in observe_processes() if row.pid == channel.process.pid), None)
                    if leader is not None and leader.state.startswith('Z'):
                        break
                    time.sleep(.02)
                self.assertIsNotNone(leader)
                self.assertTrue(leader.state.startswith('Z'))
                self.assertIsNone(channel.process.returncode)
                self.assertIn(child, live_group_members(channel.process.pid))
                stop_process(channel.process, grace_seconds=.1, kill_seconds=.5)
                self.assertEqual(live_group_members(channel.process.pid), [])
                self.assertEqual(channel.process.returncode, 0)
            finally:
                channel.close()

    def test_term_exiting_leader_cannot_hide_term_ignoring_child_or_kill_an_unrelated_group(self):
        unrelated = ProcessChannel([sys.executable, '-c', 'import time; time.sleep(60)'], os.environ.copy())
        try:
            with tempfile.TemporaryDirectory() as temp:
                channel, child = self.descendant_group(Path(temp) / 'pid', exit_leader=False)
                try:
                    stop_process(channel.process, grace_seconds=.1, kill_seconds=.5)
                    self.assertEqual(live_group_members(channel.process.pid), [])
                    self.assertTrue(unrelated.alive())
                finally:
                    channel.close()
        finally:
            unrelated.close()

    def test_unregistered_or_parent_group_is_refused(self):
        process = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
        try:
            with self.assertRaisesRegex(ManagerError, 'not created and recorded') as refused:
                stop_process(process)
            self.assertEqual(refused.exception.code, 'PROCESS_OWNERSHIP_UNAVAILABLE')
            process._cadence_owned_group = os.getpgrp()
            with self.assertRaisesRegex(ManagerError, 'not created and recorded'):
                stop_process(process)
            self.assertIsNone(process.poll())
        finally:
            process.terminate()
            process.wait(timeout=2)

    def test_cancellation_cannot_report_success_when_owned_cleanup_is_unverified(self):
        import errno
        import threading
        channel = ProcessChannel([sys.executable, '-c', 'import time; time.sleep(60)'], os.environ.copy())
        cancel = threading.Event()
        cancel.set()
        def bounded_stop(process):
            stop_process(process, grace_seconds=.05, kill_seconds=.05)
        try:
            with patch('owned_process.subprocess.check_output', side_effect=PermissionError(errno.EPERM, 'Operation not permitted')), \
                    patch('native_runtime.stop_process', side_effect=bounded_stop):
                with self.assertRaises(ManagerError) as caught:
                    channel.wait('ready', cancel=cancel, progress=lambda _: None, timeout=1)
                self.assertEqual(caught.exception.code, 'PROCESS_CLEANUP_UNVERIFIED')
                self.assertEqual(caught.exception.phase, 'process-control')
                self.assertIn('Cancellation is not confirmed', str(caught.exception))
                self.assertIsNone(channel.process.returncode)
            channel.close()
            self.assertIsNotNone(channel.process.returncode)
        finally:
            channel.close()


if __name__ == '__main__':
    unittest.main()
