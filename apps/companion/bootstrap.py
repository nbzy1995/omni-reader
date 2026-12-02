"""Read-only interpreter discovery and reversible isolated companion bootstrap.

This module has no third-party imports. It may be controlled by a Rosetta Python;
every selected interpreter is independently executed and checked before use.
"""
from __future__ import annotations

import argparse
import ctypes
from dataclasses import asdict, dataclass
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time
from typing import Mapping


class BootstrapError(RuntimeError):
    pass


def _architecture(value: str) -> str:
    return {'aarch64': 'arm64', 'amd64': 'x86_64'}.get(value.lower(), value.lower())


def _sysctl_int(name: str) -> int | None:
    """Query this process, not the architecture of a separately spawned sysctl."""
    try:
        function = ctypes.CDLL(None, use_errno=True).sysctlbyname
        function.argtypes = [ctypes.c_char_p, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]
        function.restype = ctypes.c_int
        value = ctypes.c_int()
        size = ctypes.c_size_t(ctypes.sizeof(value))
        if function(name.encode('ascii'), ctypes.byref(value), ctypes.byref(size), None, 0) == 0:
            return value.value
    except (AttributeError, OSError):
        pass
    return None


@dataclass(frozen=True)
class HostFacts:
    system: str
    process_arch: str
    physical_arch: str
    rosetta: bool = False


def detect_host() -> HostFacts:
    system, process_arch = platform.system(), _architecture(platform.machine())
    physical_arch, rosetta = process_arch, False
    if system == 'Darwin':
        rosetta = _sysctl_int('sysctl.proc_translated') == 1
        if _sysctl_int('hw.optional.arm64') == 1 or rosetta or process_arch == 'arm64':
            physical_arch = 'arm64'
        else:
            # Restricted runners can deny both sysctls even on Apple Silicon.
            # Establish ARM execution with an absolute, side-effect-free system
            # binary instead of treating the controller's Rosetta arch as the
            # physical host. A failed/denied probe never establishes ARM.
            try:
                if _result(('/usr/bin/arch', '-arm64', '/usr/bin/true'), timeout=5).returncode == 0:
                    physical_arch = 'arm64'
            except (OSError, subprocess.TimeoutExpired):
                pass
        # When sysctl is denied, successful ARM execution plus an x86 controller
        # still establishes that this controller is running translated.
        rosetta = rosetta or (physical_arch == 'arm64' and process_arch == 'x86_64')
    return HostFacts(system, process_arch, physical_arch, rosetta)


@dataclass(frozen=True)
class PythonProbe:
    valid: bool
    path: str
    command: tuple[str, ...]
    version: str = ''
    architecture: str = ''
    base_executable: str = ''
    prefix: str = ''
    base_prefix: str = ''
    error: str = ''

    @property
    def is_venv(self) -> bool:
        return bool(self.prefix and self.base_prefix and self.prefix != self.base_prefix)


PROBE = """import json,platform,sys
print(json.dumps({'version': platform.python_version(), 'versionInfo': list(sys.version_info[:2]),
 'architecture': platform.machine(), 'system': platform.system(),
 'baseExecutable': getattr(sys, '_base_executable', sys.executable),
 'prefix': sys.prefix, 'basePrefix': sys.base_prefix, 'implementation': sys.implementation.name}))
"""


def _executable(value: str | Path, env: Mapping[str, str] | None = None) -> str:
    value = os.path.expanduser(str(value))
    # Do not resolve symlinks: doing so bypasses a virtualenv's pyvenv.cfg.
    if os.sep not in value:
        return shutil.which(value, path=(os.environ if env is None else env).get('PATH')) or value
    return os.path.abspath(value)


def _result(command: list[str] | tuple[str, ...], *, env=None, timeout=15) -> subprocess.CompletedProcess:
    return subprocess.run(command, env=env, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, timeout=timeout, check=False)


def probe_python(executable: str | Path, host: HostFacts | None = None) -> PythonProbe:
    """Validate actual execution architecture; never create, install or mutate an env.

    ``command`` is the safe launch prefix (without Python flags). Consumers must
    retain it, including ``arch -arm64`` on physical Apple Silicon.
    """
    host = host or detect_host()
    path = _executable(executable)
    command = ('/usr/bin/arch', '-arm64', path) if host.system == 'Darwin' and host.physical_arch == 'arm64' else (path,)
    details = {}
    try:
        result = _result((*command, '-I', '-B', '-c', PROBE))
        if result.returncode:
            direct = _result((path, '-I', '-B', '-c', PROBE)) if len(command) > 1 else result
            try:
                parsed = json.loads(direct.stdout)
                if isinstance(parsed, dict):
                    details = parsed
            except (ValueError, TypeError):
                pass
            observed = f"Python {details.get('version', '?')} {details.get('architecture', '?')}; " if details else ''
            raise BootstrapError(observed + (result.stderr.strip() or result.stdout.strip() or f'exit {result.returncode}'))
        parsed = json.loads(result.stdout)
        if not isinstance(parsed, dict):
            raise BootstrapError('Interpreter returned invalid inspection metadata.')
        details = parsed
        if any(not isinstance(details.get(key), str) for key in ('version', 'architecture', 'system', 'baseExecutable', 'prefix', 'basePrefix')) or \
                not isinstance(details.get('versionInfo'), list) or len(details['versionInfo']) != 2 or \
                any(type(item) is not int for item in details['versionInfo']):
            raise BootstrapError('Interpreter returned invalid inspection metadata.')
        version = tuple(details['versionInfo'])
        architecture = _architecture(details['architecture'])
        reason = None
        if details.get('implementation') != 'cpython':
            reason = 'CPython is required by the native model dependencies.'
        elif not (3, 10) <= version < (3, 13):
            reason = 'Python 3.10–3.12 is required; 3.12 is recommended.'
        elif details.get('system') != host.system:
            reason = f"Interpreter reports {details.get('system')}, expected {host.system}."
        elif architecture != host.physical_arch:
            reason = f'Interpreter executes as {architecture}; this host requires native {host.physical_arch}.'
        elif host.system == 'Darwin' and host.physical_arch != 'arm64':
            reason = 'The native companion is packaged for Apple Silicon macOS, not Intel macOS.'
        elif host.system not in ('Darwin', 'Linux') or host.physical_arch not in ('arm64', 'x86_64'):
            reason = f'Native companion installation is not packaged for {host.system} {host.physical_arch}.'
        return PythonProbe(not reason, path, command, details['version'], architecture,
                           os.path.realpath(details['baseExecutable']), details['prefix'],
                           details['basePrefix'], reason or '')
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError, BootstrapError) as error:
        return PythonProbe(False, path, command, str(details.get('version', '')),
                           _architecture(str(details.get('architecture', ''))), error=str(error)[:2000])


def installed_uv_root(env: Mapping[str, str]) -> Path:
    # uv documents these Unix installation paths. Filesystem discovery avoids
    # uv creating a cache or temporary directory, including during --check.
    if env.get('UV_PYTHON_INSTALL_DIR'):
        return Path(env['UV_PYTHON_INSTALL_DIR']).expanduser()
    data = Path(env['XDG_DATA_HOME']).expanduser() if env.get('XDG_DATA_HOME') else Path(env.get('HOME', str(Path.home()))) / '.local/share'
    return data / 'uv/python'


def discover_candidates(env: Mapping[str, str] | None = None) -> list[str]:
    env = os.environ if env is None else env
    paths: list[str] = []
    directories = [Path(item or os.curdir) for item in env.get('PATH', '').split(os.pathsep)]
    directories += [Path(env.get('HOME', str(Path.home()))) / '.local/bin', Path('/opt/homebrew/bin')]
    uv_root = installed_uv_root(env)
    for minor in (12, 11, 10):
        for directory in directories:
            candidate = directory / f'python3.{minor}'
            if candidate.is_file() and os.access(candidate, os.X_OK):
                paths.append(str(candidate.absolute()))
        managed = list(uv_root.glob(f'cpython-3.{minor}.*-*/bin/python3'))
        managed += list(uv_root.glob(f'cpython-3.{minor}-*/bin/python3'))
        managed.sort(key=lambda path: tuple(int(n) for n in re.findall(r'\d+', path.parent.parent.name.split('-')[1])), reverse=True)
        paths.extend(str(path.absolute()) for path in managed if path.is_file())
        framework = Path(f'/Library/Frameworks/Python.framework/Versions/3.{minor}/bin/python3')
        if framework.is_file():
            paths.append(str(framework))
    for directory in directories:
        for name in ('python3', 'python'):
            candidate = directory / name
            if candidate.is_file() and os.access(candidate, os.X_OK):
                paths.append(str(candidate.absolute()))
    return list(dict.fromkeys(paths))


def dependency_error(python: PythonProbe, root: Path) -> str | None:
    pins = dict(re.findall(r'^([A-Za-z0-9_.-]+)==([^\s#]+)', (root / 'requirements.txt').read_text(), re.M))
    script = """import contextlib,importlib,importlib.metadata,json,sys
expected=json.loads(sys.argv[1]); errors=[]
for name,wanted in expected.items():
 try: actual=importlib.metadata.version(name)
 except importlib.metadata.PackageNotFoundError: actual='not installed'
 if actual!=wanted: errors.append(name+'=='+wanted+' required; found '+actual)
 if actual==wanted:
  try:
   with contextlib.redirect_stdout(sys.stderr): importlib.import_module(name.replace('-', '_'))
  except Exception as error: errors.append(name+' import failed: '+type(error).__name__+': '+str(error))
print(json.dumps(errors))
"""
    try:
        result = _result((*python.command, '-I', '-B', '-c', script, json.dumps(pins)))
        if result.returncode:
            return result.stderr.strip() or f'Dependency inspection exited {result.returncode}.'
        errors = json.loads(result.stdout)
        if not isinstance(errors, list) or any(not isinstance(error, str) for error in errors):
            return 'Interpreter returned invalid dependency inspection metadata.'
        return '; '.join(errors) if errors else None
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        return str(error)


@dataclass
class BootstrapPlan:
    host: HostFacts
    selected: PythonProbe
    existing: PythonProbe | None
    action: str
    dependency_error: str | None
    observations: list[str]

    @property
    def ready(self) -> bool:
        return self.action in ('reuse', 'external') and not self.dependency_error


def describe(probe: PythonProbe) -> str:
    return f'{probe.path}: Python {probe.version or "unknown"} {probe.architecture or "unknown"}' + (f' — {probe.error}' if probe.error else '')


def select_plan(root: Path, *, env: Mapping[str, str] | None = None, host: HostFacts | None = None) -> BootstrapPlan:
    env, host = (os.environ if env is None else env), host or detect_host()
    local = root / '.venv/bin/python'
    existing = probe_python(local, host) if os.path.lexists(root / '.venv') else None
    observations = [f'Existing .venv: {describe(existing)}'] if existing else []
    if existing and existing.valid and not existing.is_venv:
        observations.append('Existing .venv does not execute as an isolated virtual environment; it will not be reused.')
    explicit = env.get('CADENCE_PYTHON')
    preferred = None
    if explicit is not None:
        if not explicit.strip():
            raise BootstrapError('CADENCE_PYTHON is empty. Set an executable path or unset it; no environment was changed.')
        preferred = probe_python(_executable(explicit, env), host)
        if not preferred.valid:
            raise BootstrapError(f'CADENCE_PYTHON was explicitly selected and is incompatible: {describe(preferred)}. No fallback or installation was attempted.')
        local_prefix = os.path.realpath(root / '.venv')
        if preferred.is_venv and os.path.realpath(preferred.prefix) != local_prefix:
            missing = dependency_error(preferred, root)
            if missing:
                raise BootstrapError(f'CADENCE_PYTHON selects an external virtualenv that is not prepared: {missing}. It was not modified; select a base Python to build the isolated companion instead.')
            return BootstrapPlan(host, preferred, existing, 'external', None, observations)
    if existing and existing.valid and existing.is_venv and (not preferred or existing.base_executable == preferred.base_executable):
        missing = dependency_error(existing, root)
        if not missing:
            return BootstrapPlan(host, existing, existing, 'reuse', None, observations)
        observations.append(f'Existing .venv dependencies: {missing}')
        preferred = preferred or probe_python(existing.base_executable, host)
    candidates = [preferred] if preferred else (probe_python(path, host) for path in discover_candidates(env))
    for candidate in candidates:
        if candidate is None:
            continue
        observations.append(describe(candidate))
        if candidate.valid:
            return BootstrapPlan(host, candidate, existing, 'migrate' if os.path.lexists(root / '.venv') else 'create',
                                 'An isolated environment with the pinned companion dependencies must be prepared.', observations)
    raise BootstrapError('No compatible native Python 3.10–3.12 was found. Install a native Python 3.12 or set CADENCE_PYTHON to one. No environment was changed.\n' + '\n'.join(observations or ['No Python candidates on PATH or in the installed uv directory.']))


def prepare_environment(plan: BootstrapPlan, root: Path) -> PythonProbe:
    if plan.ready:
        return plan.selected
    # macOS can expose one directory through /var and /private/var. Resolve the
    # owned root before deriving staging, active and backup paths so rollback
    # compares the same physical spelling. Do not resolve bin/python itself:
    # its virtualenv path is needed to retain the isolated interpreter prefix.
    root = root.resolve(strict=True)
    # Stable target paths keep venv shebangs valid. Only a small .venv symlink is
    # promoted; the old environment is preserved intact at a named backup.
    import fcntl
    environments = root / '.cadence-environments'
    if environments.is_symlink():
        raise BootstrapError('The managed environment directory is a symlink; no environment was changed.')
    environments.mkdir(exist_ok=True)
    with (environments / 'bootstrap.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise BootstrapError('Another companion bootstrap is running. Wait for it to finish, then retry.') from error
        target = Path(tempfile.mkdtemp(prefix=f'python-{plan.selected.version}-{plan.host.physical_arch}-', dir=environments))
        link = root / f'.venv-next-{target.name}'
        backup = None
        try:
            isolated = {key: value for key, value in os.environ.items()
                        if not key.startswith('PIP_') and key not in ('PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV')}
            isolated.update({'PYTHONDONTWRITEBYTECODE': '1', 'PIP_CONFIG_FILE': os.devnull, 'PIP_NO_INPUT': '1'})
            print(f'Bootstrap: creating isolated native environment at {target}', flush=True)
            subprocess.run([*plan.selected.command, '-E', '-s', '-B', '-m', 'venv', str(target)], env=isolated, check=True)
            candidate = probe_python(target / 'bin/python', plan.host)
            if not candidate.valid or not candidate.is_venv:
                raise BootstrapError(f'The newly created environment failed verification: {describe(candidate)}')
            print('Bootstrap: installing pinned lightweight companion dependencies.', flush=True)
            subprocess.run([*candidate.command, '-E', '-s', '-B', '-m', 'pip', 'install', '-r', str(root / 'requirements.txt')], env=isolated, check=True)
            missing = dependency_error(candidate, root)
            if missing:
                raise BootstrapError(f'Dependency verification failed: {missing}')
            digest = hashlib.sha256((root / 'requirements.txt').read_bytes()).hexdigest()
            (target / '.cadence-requirements-sha256').write_text(digest + '\n')
            link.symlink_to(target.relative_to(root), target_is_directory=True)
            try:
                if os.path.lexists(root / '.venv'):
                    backup = root / f'.venv-backup-{time.strftime("%Y%m%d-%H%M%S")}-{target.name.rsplit("-", 1)[-1]}'
                    (root / '.venv').rename(backup)
                os.replace(link, root / '.venv')
                activated = probe_python(root / '.venv/bin/python', plan.host)
                if not activated.valid or not activated.is_venv:
                    raise BootstrapError(f'Activated environment failed verification: {describe(activated)}')
            except BaseException:
                # Verification can be interrupted after promotion. Remove only
                # our own link before restoring the preserved environment; do
                # not mask the original failure if rollback itself fails.
                active = root / '.venv'
                try:
                    if active.is_symlink() and os.path.realpath(active) == str(target):
                        active.unlink()
                    if backup is not None and os.path.lexists(backup):
                        if os.path.lexists(active):
                            raise BootstrapError(f'An unexpected .venv path prevents rollback; the original remains at {backup}.')
                        backup.rename(active)
                except (OSError, BootstrapError) as rollback_error:
                    print(f'Bootstrap rollback failed: {rollback_error}', file=sys.stderr)
                raise
            if backup:
                print(f'Bootstrap: previous environment preserved at {backup}', flush=True)
            print('Bootstrap: native companion environment verified and selected.', flush=True)
            return activated
        except BaseException:
            if link.is_symlink():
                try:
                    link.unlink()
                except OSError as cleanup_error:
                    print(f'Bootstrap link cleanup failed at {link}: {cleanup_error}', file=sys.stderr)
            # Only this operation's unselected staging environment is removed.
            if not (root / '.venv').is_symlink() or os.path.realpath(root / '.venv') != str(target):
                try:
                    shutil.rmtree(target)
                except OSError as cleanup_error:
                    print(f'Bootstrap staging cleanup failed at {target}: {cleanup_error}', file=sys.stderr)
            raise


def report(plan: BootstrapPlan, *, check_only: bool = False) -> None:
    print(f'Bootstrap host: {plan.host.system}; physical {plan.host.physical_arch}; controller {plan.host.process_arch}; Rosetta {plan.host.rosetta}.')
    for observation in plan.observations:
        print(observation)
    print(f'Bootstrap selected: {describe(plan.selected)}')
    print(f'Bootstrap action: {plan.action}; prepared ready: {str(plan.ready).lower()}.')
    if check_only:
        print('Check only: no files, environments, packages, or model assets have been changed. Run the launcher without --check to prepare this environment.')


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true', help='Read-only interpreter, architecture and dependency diagnostics.')
    mode.add_argument('--resolve-json', action='store_true', help='Read-only prepared-environment command for the development bridge.')
    args = parser.parse_args(argv)
    root = Path(__file__).absolute().parent
    try:
        plan = select_plan(root)
        if args.resolve_json:
            if not plan.ready:
                raise BootstrapError(f'Companion environment is not prepared ({plan.action}). Run apps/companion/start-mac.command first. ' + '\n'.join(plan.observations))
            print(json.dumps({'command': list(plan.selected.command), 'python': plan.selected.path,
                              'host': asdict(plan.host), 'interpreter': asdict(plan.selected), 'action': plan.action}))
            return 0
        report(plan, check_only=args.check)
        if args.check:
            return 0
        selected = prepare_environment(plan, root)
        if not selected.valid:
            raise BootstrapError(f'Prepared environment is unavailable: {describe(selected)}')
        child_env = {**os.environ, 'CADENCE_PYTHON': selected.path, 'PYTHONDONTWRITEBYTECODE': '1',
                     'ORT_DISABLE_TELEMETRY': '1', 'HF_HUB_DISABLE_TELEMETRY': '1'}
        print('Omni Reader local speech is starting at http://127.0.0.1:8765. Keep this window open; Control-C stops it.', flush=True)
        return subprocess.call([*selected.command, '-E', '-s', '-B', '-u', str(root / 'bridge.py')], cwd=root, env=child_env)
    except (BootstrapError, OSError, subprocess.SubprocessError) as error:
        print(f'Bootstrap failed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
