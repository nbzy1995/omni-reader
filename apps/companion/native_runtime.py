"""Subprocess installer and resident JSON-lines runtime for managed native models."""
from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import signal
import subprocess
import sys
import threading
import time

from model_catalog import ModelSpec
from model_manager import HERE, JobCancelled, ManagerError, OWNER

PROTOCOL = 'cadence-native-v1'


def environment_name(spec: ModelSpec, component: str) -> str:
    # CUDA and CPU wheels are different compatibility families. Both Qwen sizes
    # still share one environment for the same explicitly configured backend.
    return component + ('-cuda' if sys.platform == 'linux' and spec.device.startswith('cuda:') else '')


def stop_process(process: subprocess.Popen):
    """Stop this process group, including pip/build children, never other apps."""
    if process.poll() is not None:
        return
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=2)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=2)


def process_environment(directory: Path, spec: ModelSpec, *, offline: bool) -> dict[str, str]:
    env = os.environ.copy()
    # Do not inherit an unrelated virtualenv, pip mirror, import path, provider
    # token or alternate model path. Every downloaded model here is public.
    for key in list(env):
        if key.startswith('PIP_') or key in ('PYTHONHOME', 'PYTHONPATH', 'VIRTUAL_ENV', 'HF_TOKEN',
                'HUGGING_FACE_HUB_TOKEN', 'CADENCE_QWEN_MODEL_PATH', 'CADENCE_ALIGNER_MODEL_PATH',
                'CADENCE_ALIGNER_URL', 'CADENCE_KOKORO_MODEL_PATH'):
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
        # The timing dependency is deliberately explicit and shares the selected
        # Qwen precision/device. Unsupported operations fail without a fallback.
        'CADENCE_ALIGNER_DTYPE': spec.precision, 'CADENCE_ALIGNER_DEVICE': spec.device,
        'OMP_NUM_THREADS': os.getenv('CADENCE_TORCH_THREADS', '4'),
    })
    return env


class ProcessChannel:
    def __init__(self, command: list[str], env: dict[str, str]):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.STDOUT, text=True, encoding='utf-8', errors='replace',
                                        env=env, cwd=str(HERE), start_new_session=True, bufsize=1)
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
                    # Third-party warnings stay out of the protocol. In particular
                    # do not reflect arbitrary library output or source text to UI.
                    pass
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
                raise ManagerError('MODEL_TIMEOUT', 'This model operation exceeded its time limit. Retry or use an explicitly configured supported device.', 504)
            try:
                message = self.lines.get(timeout=.1)
            except queue.Empty:
                continue
            if message.get('event') == 'progress':
                progress(message['progress'])
            elif message.get('event') == 'error' and (request_id is None or message.get('id') == request_id):
                raise ManagerError(message.get('code', 'MODEL_RUNTIME_ERROR'), message.get('message', 'The native model failed.'), 422)
            elif message.get('event') == event and (request_id is None or message.get('id') == request_id):
                return message.get('result', {})
            elif message.get('event') == 'exit':
                raise ManagerError('RUNTIME_EXITED', 'The native process exited before completing the operation. Retry Install/Load; check supported Python, available memory, and the selected device.', 503)

    def request(self, operation: str, body: dict, cancel: threading.Event, progress, timeout: float = 600):
        self._next_id += 1
        request_id = self._next_id
        try:
            self.process.stdin.write(json.dumps({'id': request_id, 'operation': operation, 'body': body}, ensure_ascii=False) + '\n')
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as exc:
            raise ManagerError('RUNTIME_EXITED', 'The native process has stopped. Load the selected model again.', 503) from exc
        return self.wait('result', cancel=cancel, progress=progress, timeout=timeout, request_id=request_id)

    def alive(self) -> bool:
        return self.process.poll() is None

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
                        progress, *, timeout: float = 3600):
    """Fixed argv only, no shell. Polling/cancellation remain responsive during pip."""
    process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               env=env, cwd=str(HERE), start_new_session=True)
    deadline = time.monotonic() + timeout
    try:
        while process.poll() is None:
            if cancel.wait(.1):
                raise JobCancelled()
            if time.monotonic() > deadline:
                raise ManagerError('INSTALL_TIMEOUT', 'Dependency installation timed out. Check network/disk space, then retry Install.', 504)
        if process.returncode:
            raise ManagerError('DEPENDENCY_INSTALL_FAILED', 'The isolated dependency installation failed. Check internet access, disk space and Python 3.10–3.12, then retry. Your global Python was not modified.', 503)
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
    required = []
    for component, requirements in components:
        venv = home / environment_name(spec, component)
        if venv.is_symlink():
            raise ManagerError('UNSAFE_MODEL_DIRECTORY', 'A shared runtime environment is a symbolic link.', 409)
        python = venv / 'bin' / 'python'
        progress({'phase': 'dependencies', 'message': f'Installing the isolated {component} runtime. Package installers do not provide a reliable total.'})
        if not python.is_file():
            run_install_command([sys.executable, '-m', 'venv', str(venv)], env, cancel, progress)
        # Explicitly choose CPU wheels unless the companion owner configured CUDA.
        # A large CUDA dependency set must not appear merely because Linux is used.
        if sys.platform == 'linux':
            index = 'https://download.pytorch.org/whl/cu128' if spec.device.startswith('cuda:') else 'https://download.pytorch.org/whl/cpu'
            run_install_command([str(python), '-m', 'pip', '--isolated', '--disable-pip-version-check', '--cache-dir', str(home / 'pip-cache'), 'install',
                                 '--no-input', '--no-user', '--index-url', index,
                                 'torch==2.9.1', 'torchaudio==2.9.1'], env, cancel, progress)
        run_install_command([str(python), '-m', 'pip', '--isolated', '--disable-pip-version-check', '--cache-dir', str(home / 'pip-cache'), 'install',
                             '--no-input', '--no-user', '--index-url', 'https://pypi.org/simple',
                             '-r', str(HERE / requirements)], env, cancel, progress)
        marker = venv / f'cadence-{spec.id if component == "tts" else "aligner"}.json'
        marker.write_text(json.dumps({'requirements': requirements, 'schema': 1}))
        required.extend({'scope': 'runtime', 'path': str(path.relative_to(home)), 'size': path.stat().st_size}
                        for path in (python, venv / 'pyvenv.cfg', marker))
        channel = ProcessChannel([str(python), '-u', str(HERE / 'managed_worker.py'),
                                  '--download', '--model', spec.id, '--directory', str(directory),
                                  '--component', component], env)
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

    def _channel(self, component: str) -> ProcessChannel:
        python = self.directory.parent / '.runtimes' / environment_name(self.spec, component) / 'bin' / 'python'
        return ProcessChannel([str(python), '-u', str(HERE / 'managed_worker.py'), '--model', self.spec.id,
                               '--directory', str(self.directory), '--component', component, '--voice', self.voice],
                              process_environment(self.directory, self.spec, offline=True))

    def start(self):
        try:
            self.tts = self._channel('tts')
            warmed = self.tts.wait('ready', cancel=self.cancel, progress=self.progress, timeout=1800)
            if self.spec.id != 'kokoro':
                self.progress({'phase': 'alignment', 'message': 'Loading the shared alignment dependency and verifying exact-source word timing.'})
                self.aligner = self._channel('aligner')
                self.aligner.wait('ready', cancel=self.cancel, progress=self.progress, timeout=60)
                aligned = self.aligner.request('align', {'text': warmed['sourceText'], 'audioBase64': warmed['audioBase64'], 'language': 'English'},
                                               self.cancel, self.progress, timeout=1800)
                if not aligned.get('timings'):
                    raise ManagerError('ALIGNMENT_NOT_READY', 'The alignment dependency did not return word timings.', 503)
            elif not warmed.get('timings'):
                raise ManagerError('TIMING_NOT_READY', 'The selected Kokoro runtime did not return model word timings.', 503)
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
            result['timings'] = aligned['timings']
            result['timing'] = 'forced-alignment'
            result.pop('warning', None)
        result['precision'] = self.spec.precision
        return result

    def alive(self) -> bool:
        return bool(self.tts and self.tts.alive() and (self.spec.id == 'kokoro' or self.aligner and self.aligner.alive()))

    def close(self):
        for channel in (self.tts, self.aligner):
            if channel:
                channel.close()
        self.tts = self.aligner = None
