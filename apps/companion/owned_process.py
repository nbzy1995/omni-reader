"""Owned POSIX groups with an unreaped child anchoring the group number.

The private Popen is never polled or waited by callers. Observing a zombie does
not reap it: its PID stays allocated until this owner has verified group cleanup.
This works on supported macOS Python 3.10–3.12 without os.waitid/WNOWAIT. Processes
must retain inherited groups; daemonizing/independent external reapers are not
supported. Observation failures are errors, never an empty process list.
"""
from __future__ import annotations

from dataclasses import dataclass
import os
import signal
import subprocess
import sys
import threading
import time

from diagnostics import diagnostic_text


class ProcessControlError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code

    def as_dict(self):
        return {'code': self.code, 'message': str(self), 'phase': 'process-control',
                'component': 'process-owner'}


@dataclass(frozen=True)
class ProcessRow:
    pid: int
    ppid: int
    pgid: int
    state: str
    rss_kib: int


def observe_processes() -> list[ProcessRow]:
    """Require a complete, parseable ps observation, including this controller."""
    try:
        output = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,pgid=,stat=,rss='],
                                         text=True, stderr=subprocess.PIPE, timeout=2)
    except (OSError, subprocess.SubprocessError) as exc:
        detail = (f'{type(exc).__name__}: {exc.strerror} (errno {exc.errno})'
                  if isinstance(exc, OSError) else type(exc).__name__)
        if isinstance(exc, subprocess.CalledProcessError):
            detail += f' (exit {exc.returncode}): ' + diagnostic_text(exc.stderr or '', 600)
        raise ProcessControlError('PROCESS_OBSERVATION_UNAVAILABLE',
            'Process observation (ps) is unavailable: ' + detail +
            '. Owned-group cleanup cannot be verified; no new native process may start.') from exc
    rows = []
    try:
        for line in output.splitlines():
            if not line.strip():
                continue
            pid, ppid, pgid, state, rss = line.split()
            row = ProcessRow(int(pid), int(ppid), int(pgid), state, int(rss))
            if row.pid < 0 or min(row.ppid, row.pgid, row.rss_kib) < 0 or not state:
                raise ValueError('invalid process row')
            rows.append(row)
        controller = [row for row in rows if row.pid == os.getpid()]
        if len(controller) != 1 or controller[0].pgid != os.getpgrp() or len({row.pid for row in rows}) != len(rows):
            raise ValueError('missing/duplicate controller or process rows')
    except (ValueError, TypeError) as exc:
        raise ProcessControlError('PROCESS_OBSERVATION_UNAVAILABLE',
            'Process observation (ps) is incomplete or malformed. No empty-group or zero-memory inference is permitted.') from exc
    return rows


def live_group_members(group: int) -> list[int]:
    return [row.pid for row in observe_processes() if row.pgid == group and not row.state.startswith('Z')]


_registry_lock = threading.RLock()
_owners: set[OwnedProcess] = set()


def assert_cleanup_verified():
    with _registry_lock:
        if any(owner._failure is not None for owner in _owners):
            raise ProcessControlError('PROCESS_CLEANUP_UNVERIFIED',
                'A previous owned process has unverified cleanup. Restore process observation and retry cleanup before starting another native operation.')


def _check_controller():
    if os.name != 'posix' or not hasattr(os, 'getsid'):
        raise ProcessControlError('PROCESS_CONTROL_UNAVAILABLE', 'Owned process cleanup requires supported POSIX process sessions.')
    if signal.getsignal(signal.SIGCHLD) != signal.SIG_DFL:
        raise ProcessControlError('PROCESS_CONTROL_UNAVAILABLE',
            'SIGCHLD is not at its default disposition. An external child reaper could invalidate process ownership; no native process was started.')


class OwnedProcess:
    """A process plus its inherited group; completion includes descendant cleanup."""
    def __init__(self, command, **options):
        self._lock = threading.RLock()
        self._failure: ProcessControlError | None = None
        self._anchor_lost = False
        self._closed = False
        self._controller = os.getpid()
        self._popen = subprocess.Popen(command, **options, start_new_session=True)
        self._pid = self._popen.pid
        self.args = self._popen.args
        self.stdin, self.stdout, self.stderr = self._popen.stdin, self._popen.stdout, self._popen.stderr
        self.returncode = None
        with _registry_lock:
            _owners.add(self)
        try:
            self._assert_anchor()
        except ProcessControlError as exc:
            self._failure = exc
            raise

    @property
    def pid(self):
        return self._pid

    def _assert_anchor(self):
        # No caller can consume the original child's wait status through this API.
        # Checking the controller/child/session as well catches accidental adoption,
        # a changed signal disposition, and externally reaped/disappeared leaders.
        if (self._anchor_lost or self._popen.returncode is not None or self._popen.pid != self._pid or self._controller != os.getpid()
                or self.pid <= 1 or self.pid == os.getpgrp()):
            self._anchor_lost = True
            raise ProcessControlError('PROCESS_OWNERSHIP_LOST', 'The original unreaped child no longer anchors this group. No group signal was sent.')
        _check_controller()
        try:
            owned = os.getpgid(self.pid) == self.pid and os.getsid(self.pid) == self.pid
        except ProcessLookupError as exc:
            # Darwin's live-process lookup can exclude an unreaped zombie.
            # ESRCH alone does not prove that our PID reservation disappeared.
            # Require a fresh, exact zombie/parent/group observation; no numeric
            # PGID-only fallback and no assumption when ps is unavailable.
            leader = next((row for row in observe_processes() if row.pid == self.pid), None)
            if (leader is not None and leader.state.startswith('Z')
                    and leader.ppid == self._controller and leader.pgid == self.pid):
                return
            self._anchor_lost = True
            raise ProcessControlError('PROCESS_OWNERSHIP_LOST', 'The original unreaped child/session could not be established. No reused or unknown group will be signalled.') from exc
        except OSError as exc:
            raise ProcessControlError('PROCESS_OWNERSHIP_UNAVAILABLE',
                'The owned child/session identity cannot be checked. No group signal was sent.') from exc
        if not owned:
            self._anchor_lost = True
            raise ProcessControlError('PROCESS_OWNERSHIP_LOST', 'The child is not the original session/group leader. No group signal was sent.')

    def _group(self):
        self._assert_anchor()
        rows = observe_processes()
        leader = next((row for row in rows if row.pid == self.pid), None)
        if leader is None or leader.ppid != self._controller or leader.pgid != self.pid:
            self._anchor_lost = True
            raise ProcessControlError('PROCESS_OWNERSHIP_LOST',
                'The unreaped owned leader is absent from process observation or has changed parent/group. Cleanup was not verified.')
        return leader, [row.pid for row in rows if row.pgid == self.pid and not row.state.startswith('Z')]

    def _reap(self):
        # Call only after a fresh observation shows no live members. Keep the
        # original PID pinned right up to this point; never poll private Popen.
        try:
            waited, status = os.waitpid(self.pid, 0)
            if waited != self.pid:
                raise ChildProcessError('unexpected child status')
        except ChildProcessError as exc:
            self._anchor_lost = True
            raise ProcessControlError('PROCESS_OWNERSHIP_LOST',
                'Another reaper consumed the owned child status; cleanup cannot be certified.') from exc
        self.returncode = self._popen.returncode = os.waitstatus_to_exitcode(status)
        self._closed, self._failure = True, None
        with _registry_lock:
            _owners.discard(self)

    def poll(self):
        with self._lock:
            if self._closed:
                return self.returncode
            try:
                leader, _ = self._group()
                if leader.state.startswith('Z'):
                    # The leader's exit is not permission to forget its children.
                    self.stop()
            except ProcessControlError as exc:
                self._failure = exc
                raise
            return self.returncode

    def wait(self, timeout=None):
        deadline = None if timeout is None else time.monotonic() + timeout
        while self.poll() is None:
            if deadline is not None and time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired(self.args, timeout)
            time.sleep(.025)
        return self.returncode

    def stop(self, *, grace_seconds=2, kill_seconds=2):
        with self._lock:
            if self._closed:
                return
            try:
                self._stop(grace_seconds=grace_seconds, kill_seconds=kill_seconds)
            except ProcessControlError as exc:
                if exc.code == 'PROCESS_OBSERVATION_UNAVAILABLE':
                    failure = ProcessControlError('PROCESS_CLEANUP_UNVERIFIED', str(exc) +
                        ' Cancellation is not confirmed. Ownership is retained for cleanup retry.')
                    self._failure = failure
                    raise failure from exc
                self._failure = exc
                raise

    def _stop(self, *, grace_seconds, kill_seconds):
        observation_failure = None
        try:
            _, members = self._group()
            if not members:
                self._reap()
                return
        except ProcessControlError as exc:
            if exc.code != 'PROCESS_OBSERVATION_UNAVAILABLE':
                raise
            observation_failure = exc
        for action, grace in ((signal.SIGTERM, grace_seconds), (signal.SIGKILL, kill_seconds)):
            # Even if ps was denied, the private unreaped child can still pin
            # this exact group. A denied/changed ownership check forbids signals.
            self._assert_anchor()
            try:
                os.killpg(self.pid, action)
            except ProcessLookupError:
                pass  # Still require observation and the original wait status.
            except OSError as exc:
                # The last live member may have exited between the observation
                # and signal. Some systems deny signalling a zombie-only group.
                # Only fresh evidence of an empty live group permits reaping.
                try:
                    _, members = self._group()
                    if not members:
                        self._reap()
                        return
                except ProcessControlError:
                    pass
                raise ProcessControlError('PROCESS_CLEANUP_UNVERIFIED',
                    f'An owned-group signal was denied ({type(exc).__name__}, errno {exc.errno}). Cleanup is unverified; no new native operation may start.') from exc
            deadline = time.monotonic() + max(0, grace)
            while True:
                try:
                    _, members = self._group()
                    if not members:
                        self._reap()
                        return
                    observation_failure = None
                except ProcessControlError as exc:
                    if exc.code != 'PROCESS_OBSERVATION_UNAVAILABLE':
                        raise
                    observation_failure = exc
                if time.monotonic() >= deadline:
                    break
                time.sleep(.05)
        detail = str(observation_failure) if observation_failure else 'The owned group still contains live processes after bounded TERM/KILL.'
        raise ProcessControlError('PROCESS_CLEANUP_UNVERIFIED',
            detail + ' Cancellation is not confirmed. The child ownership is retained for cleanup retry; new native work is blocked.')


def ensure_process_control():
    """A harmless child verifies session creation, observation, signals and reaping."""
    assert_cleanup_verified()
    _check_controller()
    observe_processes()  # A denied ps must fail before even the harmless probe.
    probe = OwnedProcess([sys.executable, '-I', '-B', '-c', 'import time; time.sleep(30)'],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    probe.stop(grace_seconds=.2, kill_seconds=.5)


def start_owned(command, **options) -> OwnedProcess:
    if any(key in options for key in ('preexec_fn', 'start_new_session', 'process_group')) or options.get('shell'):
        raise ProcessControlError('PROCESS_CONTROL_UNAVAILABLE', 'Native commands must use the owned session launcher without shell or process overrides.')
    ensure_process_control()
    return OwnedProcess(command, **options)


def stop_owned(process, *, grace_seconds=2, kill_seconds=2):
    if process is None:
        return
    if not isinstance(process, OwnedProcess):
        raise ProcessControlError('PROCESS_OWNERSHIP_UNAVAILABLE',
            'Refusing to stop a process group not created and recorded by this owner.')
    process.stop(grace_seconds=grace_seconds, kill_seconds=kill_seconds)


def recover_process_control():
    """An explicit retry may finish quarantined cleanup; it never adopts groups."""
    with _registry_lock:
        pending = [owner for owner in _owners if owner._failure is not None]
    for owner in pending:
        owner.stop()
    ensure_process_control()


def main():
    """Read-only capability check apart from one harmless, owned probe child."""
    import argparse
    import json
    parser = argparse.ArgumentParser(description='Check process observation and owned cleanup without starting a model.')
    parser.add_argument('--check', action='store_true', required=True)
    parser.parse_args()
    report = {'ready': False, 'phase': 'process-control', 'heavyProcessStarted': False}
    try:
        ensure_process_control()
        report['ready'] = True
        report['probeCleanupVerified'] = True
    except ProcessControlError as exc:
        report['error'] = exc.as_dict()
    print(json.dumps(report, indent=2))
    return 0 if report['ready'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
