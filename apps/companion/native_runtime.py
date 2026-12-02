"""Subprocess installer and resident JSON-lines runtime for managed native models."""
from __future__ import annotations

import json
import base64
import hashlib
import os
from collections import deque
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from bootstrap import detect_host, probe_python
from model_catalog import ModelSpec
from model_manager import HERE, JobCancelled, ManagerError, OWNER
from diagnostics import diagnostic_text, failure_summary
from owned_process import ProcessControlError, start_owned, stop_owned, live_group_members

PROTOCOL = 'cadence-native-v1'


def validated_alignment(aligned: dict, source: str, audio_base64: str) -> str:
    """Keep coarse verified audio distinct from real model word timestamps."""
    timing = aligned.get('timing', 'forced-alignment')
    if timing == 'verified-passage':
        fallback = aligned.get('passageFallback')
        verification = fallback.get('verification') if isinstance(fallback, dict) else None
        try:
            approved = (
                aligned.get('timings') == []
                and fallback.get('reason') == 'word-alignment-unavailable'
                and fallback.get('granularity') == 'passage'
                and fallback.get('charStart') == 0
                and fallback.get('charEnd') == len(source.encode('utf-16-le')) // 2
                and isinstance(verification, dict)
                and verification.get('method') == 'independent-unprompted-asr-lexical-agreement'
                and verification.get('completeLexicalAgreement') is True
                and verification.get('sourcePromptUsed') is False
                and type(verification.get('wordCount')) is int
                and verification['wordCount'] > 0
                and isinstance(verification.get('pcmFloat32Sha256'), str)
                and len(verification['pcmFloat32Sha256']) == 64
                and all(character in '0123456789abcdef' for character in verification['pcmFloat32Sha256'])
                and verification.get('sourceSha256') == hashlib.sha256(source.encode('utf-8')).hexdigest()
                and verification.get('audioSha256') == hashlib.sha256(base64.b64decode(audio_base64, validate=True)).hexdigest()
            )
        except (AttributeError, TypeError, ValueError):
            approved = False
        if not approved:
            raise ManagerError('ADHERENCE_UNVERIFIED', 'Passage audio lacks independent verification of this exact source and WAV. It was not made playable.',
                               422, phase='alignment', component='verifier')
        return timing
    if timing != 'forced-alignment' or aligned.get('passageFallback') or not aligned.get('timings'):
        raise ManagerError('ALIGNMENT_NOT_READY', 'The alignment dependency returned neither word timing nor independently verified passage audio.',
                           503, phase='alignment', component='aligner')
    return timing


def environment_name(spec: ModelSpec, component: str) -> str:
    # CUDA and CPU wheels are different compatibility families. Both Qwen sizes
    # still share one environment for the same explicitly configured backend.
    return component + ('-cuda' if sys.platform == 'linux' and spec.device.startswith('cuda:') else '')


def process_control_error(exc: ProcessControlError) -> ManagerError:
    return ManagerError(exc.code, str(exc), 503, phase='process-control', component='process-owner')


def stop_process(process, *, grace_seconds=2, kill_seconds=2):
    try:
        stop_owned(process, grace_seconds=grace_seconds, kill_seconds=kill_seconds)
    except ProcessControlError as exc:
        raise process_control_error(exc) from exc


def process_environment(directory: Path, spec: ModelSpec, *, offline: bool) -> dict[str, str]:
    env = os.environ.copy()
    # Do not inherit an unrelated virtualenv, pip mirror, import path, provider
    # token or alternate model path. Every downloaded model here is public.
    for key in list(env):
        if key.startswith('PIP_') or key in ('PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'HF_TOKEN',
                'HUGGING_FACE_HUB_TOKEN', 'CADENCE_QWEN_MODEL_PATH', 'CADENCE_ALIGNER_MODEL_PATH',
                'CADENCE_ALIGNER_URL', 'CADENCE_KOKORO_MODEL_PATH', 'CADENCE_VERIFIER_MODEL_PATH'):
            env.pop(key, None)
    env.update({
        'PYTHONNOUSERSITE': '1', 'PYTHONUNBUFFERED': '1', 'PYTHONDONTWRITEBYTECODE': '1',
        'PIP_CONFIG_FILE': os.devnull, 'ORT_DISABLE_TELEMETRY': '1', 'HF_HUB_DISABLE_TELEMETRY': '1',
        'HF_HUB_DISABLE_IMPLICIT_TOKEN': '1', 'HF_HUB_DISABLE_PROGRESS_BARS': '1',
        'HF_HUB_DISABLE_XET': '1',
        'HF_HOME': str(directory.parent / '.runtimes' / 'hub-cache'),
        'HF_HUB_OFFLINE': '1' if offline else '0', 'TRANSFORMERS_OFFLINE': '1' if offline else '0',
        'CADENCE_QWEN_DTYPE': spec.precision, 'CADENCE_QWEN_DEVICE': spec.device,
        'CADENCE_KOKORO_DEVICE': spec.device, 'CADENCE_MANAGED_MODEL_ID': spec.id,
        'CADENCE_KOKORO_MODEL_PATH': str(directory / 'assets'),
        'CADENCE_QWEN_MODEL_PATH': str(directory / 'assets'),
        'CADENCE_ALIGNER_MODEL_PATH': str(directory.parent / '.runtimes' / 'aligner-assets'),
        'CADENCE_VERIFIER_MODEL_PATH': str(directory.parent / '.runtimes' / 'verifier-assets'),
        # The timing dependency is deliberately explicit and shares the selected
        # Qwen precision/device. Unsupported operations fail without a fallback.
        'CADENCE_ALIGNER_DTYPE': spec.precision, 'CADENCE_ALIGNER_DEVICE': spec.device,
        'OMP_NUM_THREADS': os.getenv('CADENCE_TORCH_THREADS', '4'),
    })
    return env


class ProcessChannel:
    def __init__(self, command: list[str], env: dict[str, str]):
        self.component = command[command.index('--component') + 1] if '--component' in command else None
        self.phase = 'downloading' if '--download' in command else 'initializing'
        self.preparation_output = deque(maxlen=12)
        self.retain_preparation_output = True
        try:
            self.process = start_owned(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace',
                                       env=env, cwd=str(HERE), bufsize=1)
        except ProcessControlError as exc:
            raise process_control_error(exc) from exc
        self.lines: queue.Queue = queue.Queue()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()
        self._next_id = 0

    def _read(self):
        try:
            for line in self.process.stdout:
                try:
                    message = json.loads(line)
                    if isinstance(message, dict) and message.get('protocol') == PROTOCOL:
                        self.lines.put(message)
                except (ValueError, TypeError):
                    # Before serving user requests, the worker only uses a fixed
                    # public warmup phrase. Retain bounded preparation diagnostics
                    # for an unexpected import/load exit; never collect book text.
                    if self.retain_preparation_output:
                        self.preparation_output.append(diagnostic_text(line, 1000))
        finally:
            self.lines.put({'event': 'exit'})

    def wait(self, event: str, *, cancel: threading.Event, progress, timeout: float, request_id: int | None = None):
        deadline = time.monotonic() + timeout
        while True:
            if cancel.is_set():
                self.close()
                raise JobCancelled()
            if time.monotonic() >= deadline:
                self.close()
                raise ManagerError('MODEL_TIMEOUT', 'This model operation exceeded its time limit. Retry or use an explicitly configured supported device.', 504,
                                   phase=self.phase, component=self.component)
            try:
                message = self.lines.get(timeout=.1)
            except queue.Empty:
                continue
            if message.get('event') == 'progress':
                self.phase = message['progress'].get('phase', self.phase)
                progress(message['progress'])
            elif message.get('event') == 'error' and (request_id is None or message.get('id') == request_id):
                failure = ManagerError(message.get('code', 'MODEL_RUNTIME_ERROR'), message.get('message', 'The native model failed.'), 422,
                                       phase=message.get('phase', self.phase), component=message.get('component', self.component),
                                       diagnostics=message.get('diagnostics'))
                failure.source_range = message.get('sourceRange')
                failure.recovery_attempts = message.get('recoveryAttempts')
                raise failure
            elif message.get('event') == event and (request_id is None or message.get('id') == request_id):
                return message.get('result', {})
            elif message.get('event') == 'exit':
                try:
                    self.process.wait(timeout=5)
                except ProcessControlError as exc:
                    raise process_control_error(exc) from exc
                diagnostics = '\n'.join(self.preparation_output) if self.retain_preparation_output else None
                raise ManagerError('RUNTIME_EXITED', f'The {self.component or "native"} process exited ({self.process.returncode}) during {self.phase}. Retry Install/Load.', 503,
                                   phase=self.phase, component=self.component, diagnostics=diagnostics,
                                   exit_code=self.process.returncode)

    def request(self, operation: str, body: dict, cancel: threading.Event, progress, timeout: float = 600):
        self.retain_preparation_output = False
        self.preparation_output.clear()
        self.phase = 'alignment' if operation == 'align' else 'generation'
        self._next_id += 1
        request_id = self._next_id
        try:
            self.process.stdin.write(json.dumps({'id': request_id, 'operation': operation, 'body': body}, ensure_ascii=False) + '\n')
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise ManagerError('RUNTIME_EXITED', 'The native process has stopped. Load the selected model again.', 503) from exc
        return self.wait('result', cancel=cancel, progress=progress, timeout=timeout, request_id=request_id)

    def alive(self) -> bool:
        try:
            return self.process.poll() is None
        except ProcessControlError as exc:
            raise process_control_error(exc) from exc

    def close(self):
        stop_process(self.process)
        self._reader.join(timeout=.3)
        for pipe in (self.process.stdin, self.process.stdout):
            if pipe:
                try:
                    pipe.close()
                except OSError:
                    pass


def run_install_command(command: list[str], env: dict[str, str], cancel: threading.Event,
                        progress, *, timeout: float = 3600, component: str | None = None):
    """Fixed argv only, no shell. Polling/cancellation remain responsive during pip."""
    with tempfile.TemporaryFile(mode='w+b') as output:
        try:
            process = start_owned(command, stdout=output, stderr=subprocess.STDOUT,
                                  env=env, cwd=str(HERE))
        except ProcessControlError as exc:
            raise process_control_error(exc) from exc
        deadline = time.monotonic() + timeout
        try:
            while process.poll() is None:
                if cancel.wait(.1):
                    raise JobCancelled()
                if time.monotonic() > deadline:
                    raise ManagerError('INSTALL_TIMEOUT', 'Dependency installation timed out. Check network/disk space, then retry Install.', 504,
                                       phase='dependencies', component=component)
            if process.returncode:
                output.seek(max(0, output.seek(0, os.SEEK_END) - 16_000))
                details = diagnostic_text(output.read().decode('utf-8', errors='replace'))
                raise ManagerError('DEPENDENCY_INSTALL_FAILED',
                                   f'Isolated {component or "native"} dependencies failed (exit {process.returncode}): {failure_summary(details)}', 503,
                                   phase='dependencies', component=component, diagnostics=details,
                                   exit_code=process.returncode)
        except ProcessControlError as exc:
            raise process_control_error(exc) from exc
        finally:
            stop_process(process)


def _runtime_home(directory: Path) -> Path:
    home = directory.parent / '.runtimes'
    if home.is_symlink():
        raise ManagerError('UNSAFE_MODEL_DIRECTORY', 'The shared runtime directory is a symbolic link.', 409)
    owner = home / 'owner.json'
    if home.exists():
        try:
            if json.loads(owner.read_text()) != OWNER:
                raise ValueError()
        except (OSError, ValueError):
            raise ManagerError('UNOWNED_MODEL_DIRECTORY', 'The shared runtime directory is not owned by Cadence and will not be changed.', 409)
    else:
        home.mkdir(parents=True, mode=0o700)
        owner.write_text(json.dumps(OWNER))
    return home


def install_model(spec: ModelSpec, directory: Path, cancel: threading.Event, progress) -> list[dict]:
    home = _runtime_home(directory)
    env = process_environment(directory, spec, offline=False)
    components = [('tts', spec.requirements)]
    if spec.id != 'kokoro':
        components.append(('aligner', 'requirements-aligner.txt'))
    host = detect_host()
    bootstrap = probe_python(sys.executable, host)
    if not bootstrap.valid:
        raise ManagerError('RUNTIME_PYTHON_UNSUPPORTED', f'The companion interpreter cannot create a supported native runtime: {bootstrap.error}',
                           503, phase='dependencies', component='bootstrap')
    required = []
    for component, requirements in components:
        venv = home / environment_name(spec, component)
        if venv.is_symlink():
            raise ManagerError('UNSAFE_MODEL_DIRECTORY', 'A shared runtime environment is a symbolic link.', 409)
        python = venv / 'bin' / 'python'
        progress({'phase': 'dependencies', 'component': component, 'message': f'Installing the isolated {component} runtime.'})
        existing = probe_python(python, host) if python.is_file() else None
        if venv.exists() and (existing is None or not existing.valid or not existing.is_venv):
            # Keep old Rosetta/unsupported/partial environments intact. Model
            # assets live alongside these environments and are never moved.
            backup = home / f'{venv.name}-backup-{time.strftime("%Y%m%d-%H%M%S")}-{uuid.uuid4().hex[:8]}'
            venv.rename(backup)
            progress({'phase': 'dependencies', 'component': component,
                      'message': f'Preserved the previous {component} environment as {backup.name}; creating a native {host.physical_arch} runtime.',
                      'diagnostics': existing.error if existing else 'The previous environment was incomplete.'})
            existing = None
        if existing is None:
            if cancel.is_set():
                raise JobCancelled()
            run_install_command([*bootstrap.command, '-m', 'venv', str(venv)], env, cancel, progress, component=component)
        runtime = probe_python(python, host)
        if not runtime.valid or not runtime.is_venv:
            raise ManagerError('RUNTIME_PYTHON_UNSUPPORTED', f'The isolated {component} interpreter failed native validation: {runtime.error or "Python did not report an isolated virtual environment."}',
                               503, phase='dependencies', component=component)
        command = list(runtime.command)
        # Explicitly choose CPU wheels unless the companion owner configured CUDA.
        # A large CUDA dependency set must not appear merely because Linux is used.
        if sys.platform == 'linux':
            index = 'https://download.pytorch.org/whl/cu128' if spec.device.startswith('cuda:') else 'https://download.pytorch.org/whl/cpu'
            run_install_command([*command, '-m', 'pip', '--isolated', '--disable-pip-version-check', '--cache-dir', str(home / 'pip-cache'), 'install',
                                 '--no-input', '--no-user', '--index-url', index,
                                 'torch==2.9.1', 'torchaudio==2.9.1'], env, cancel, progress, component=component)
        run_install_command([*command, '-m', 'pip', '--isolated', '--disable-pip-version-check', '--cache-dir', str(home / 'pip-cache'), 'install',
                             '--no-input', '--no-user', '--index-url', 'https://pypi.org/simple',
                             '-r', str(HERE / requirements)], env, cancel, progress, component=component)
        marker = venv / f'cadence-{spec.id if component == "tts" else "aligner"}.json'
        marker.write_text(json.dumps({'requirements': requirements, 'schema': 1}))
        required.extend({'scope': 'runtime', 'path': str(path.relative_to(home)), 'size': path.stat().st_size}
                        for path in (python, venv / 'pyvenv.cfg', marker))
        for asset_component in (('aligner', 'verifier') if component == 'aligner' else ('tts',)):
            channel = ProcessChannel([*command, '-u', str(HERE / 'managed_worker.py'),
                                      '--download', '--model', spec.id, '--directory', str(directory),
                                      '--component', asset_component], env)
            try:
                manifest = channel.wait('downloaded', cancel=cancel, progress=progress, timeout=7200)
                required.extend(manifest['requiredFiles'])
            finally:
                channel.close()
    return required


class NativeRuntime:
    def __init__(self, spec: ModelSpec, directory: Path, voice: str, cancel: threading.Event, progress):
        self.spec, self.directory, self.voice = spec, directory, voice
        self.cancel, self.progress = cancel, progress
        self.tts: ProcessChannel | None = None
        self.aligner: ProcessChannel | None = None
        self.readiness_timing: str | None = None

    def _channel(self, component: str) -> ProcessChannel:
        python = self.directory.parent / '.runtimes' / environment_name(self.spec, component) / 'bin' / 'python'
        runtime = probe_python(python)
        if not runtime.valid or not runtime.is_venv:
            raise ManagerError('RUNTIME_PYTHON_UNSUPPORTED', f'The isolated {component} interpreter is not a supported native environment. Retry Install. {runtime.error}',
                               503, phase='initializing', component=component)
        return ProcessChannel([*runtime.command, '-u', str(HERE / 'managed_worker.py'), '--model', self.spec.id,
                               '--directory', str(self.directory), '--component', component, '--voice', self.voice],
                              process_environment(self.directory, self.spec, offline=True))

    def start(self):
        try:
            self.tts = self._channel('tts')
            warmed = self.tts.wait('ready', cancel=self.cancel, progress=self.progress, timeout=1800)
            if self.spec.id != 'kokoro':
                self.progress({'phase': 'alignment', 'component': 'aligner', 'message': 'Loading the aligner and checking source word timing.'})
                self.aligner = self._channel('aligner')
                self.aligner.wait('ready', cancel=self.cancel, progress=self.progress, timeout=60)
                aligned = self.aligner.request('align', {'text': warmed['sourceText'], 'audioBase64': warmed['audioBase64'], 'language': 'English', '_preparationCheck': True},
                                               self.cancel, self.progress, timeout=1800)
                self.readiness_timing = validated_alignment(aligned, warmed['sourceText'], warmed['audioBase64'])
            elif not warmed.get('timings'):
                raise ManagerError('TIMING_NOT_READY', 'The selected Kokoro runtime did not return model word timings.', 503)
            else:
                self.readiness_timing = 'model'
        except BaseException:
            self.close()
            raise

    def narrate(self, body: dict) -> dict:
        result = self.tts.request('narrate', body, self.cancel, self.progress)
        if result.get('sourceText') != body['text'] or result.get('model') != self.spec.id:
            raise ManagerError('SOURCE_MISMATCH', 'The runtime returned different source text or model identity. Its output was rejected.', 422)
        if self.aligner:
            aligned = self.aligner.request('align', {'text': body['text'], 'audioBase64': result['audioBase64'],
                                                    'language': body.get('language', 'English')}, self.cancel, self.progress)
            result['timing'] = validated_alignment(aligned, body['text'], result['audioBase64'])
            result['timings'] = aligned['timings']
            if result['timing'] == 'verified-passage':
                result['passageFallback'] = aligned['passageFallback']
            if aligned.get('alignmentRecovery'):
                result['alignmentRecovery'] = aligned['alignmentRecovery']
            result.pop('warning', None)
        result['precision'] = self.spec.precision
        return result

    def alive(self) -> bool:
        return bool(self.tts and self.tts.alive() and (self.spec.id == 'kokoro' or self.aligner and self.aligner.alive()))

    def close(self):
        errors = []
        for name in ('tts', 'aligner'):
            channel = getattr(self, name)
            if channel:
                try:
                    channel.close()
                    setattr(self, name, None)
                except Exception as exc:
                    errors.append(exc)
        self.readiness_timing = None
        if errors:
            # Keep failed channels owned and attempt both before reporting failure.
            raise errors[0]
