"""One native model job and one resident TTS runtime, outside the web process.

All executable paths, model identities, revisions and requirements are chosen by
the companion. Browser requests cannot submit commands, URLs or filesystem paths.
"""
from __future__ import annotations

import atexit
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import sys
import threading
import time
from typing import Callable
import uuid

from model_catalog import MANAGER_SCHEMA, ModelSpec, model_specs

HERE = Path(__file__).resolve().parent
OWNER = {'application': 'cadence-native-models', 'schema': MANAGER_SCHEMA}


class ManagerError(Exception):
    def __init__(self, code: str, message: str, status: int = 409):
        super().__init__(message)
        self.code, self.status = code, status


class JobCancelled(Exception):
    pass


def default_home() -> Path:
    configured = os.getenv('CADENCE_MODEL_HOME')
    if configured:
        return Path(configured).expanduser().absolute()
    if sys.platform == 'darwin':
        return Path.home() / 'Library' / 'Application Support' / 'Cadence' / 'models'
    return Path(os.getenv('XDG_DATA_HOME', str(Path.home() / '.local' / 'share'))) / 'cadence' / 'models'


def support_error(spec: ModelSpec) -> str | None:
    if sys.platform not in ('darwin', 'linux') or platform.machine().lower() not in ('x86_64', 'amd64', 'aarch64', 'arm64'):
        return 'This companion currently supports macOS or Linux on x64/ARM64. A Windows installer has not been implemented.'
    if sys.platform == 'darwin' and platform.machine().lower() not in ('arm64', 'aarch64'):
        return 'This pinned PyTorch runtime has macOS Apple Silicon wheels only. An Intel Mac runtime has not been packaged; no installation was attempted.'
    if not (3, 10) <= sys.version_info[:2] < (3, 13):
        return 'Run the companion with Python 3.10–3.12 (3.12 recommended). No model installation was attempted.'
    if spec.precision not in ('float32', 'bfloat16', 'float16'):
        return 'The configured precision is unsupported. Choose float32, bfloat16, or float16 in the companion settings.'
    if spec.device not in ('cpu', 'mps') and not (spec.device.startswith('cuda:') and spec.device[5:].isdigit()):
        return 'The configured device must be cpu, mps, or cuda:<device number>.'
    if spec.device == 'mps' and sys.platform != 'darwin':
        return 'The explicitly selected MPS device requires macOS; the companion will not substitute CPU.'
    return None


def fingerprint(spec: ModelSpec) -> str:
    digest = hashlib.sha256(json.dumps(spec.__dict__, sort_keys=True).encode())
    for name in ('requirements.txt', spec.requirements, 'requirements-aligner.txt', 'model_catalog.py', 'speech_engine.py', 'managed_worker.py'):
        path = HERE / name
        digest.update(name.encode())
        if path.exists():
            digest.update(path.read_bytes())
    return digest.hexdigest()


class Job:
    def __init__(self, model_id: str, action: str):
        self.id = uuid.uuid4().hex
        self.model_id, self.action = model_id, action
        self.cancel = threading.Event()
        self.thread: threading.Thread | None = None


class ModelManager:
    def __init__(self, home: Path | None = None, *, installer: Callable | None = None,
                 runtime_factory: Callable | None = None, supported: Callable = support_error):
        self.home = (home or default_home()).absolute()
        self.specs = model_specs()
        self.supported = supported
        self._installer = installer
        self._runtime_factory = runtime_factory
        self._lock = threading.RLock()
        self._job: Job | None = None
        self._resident = None
        self._resident_id: str | None = None
        self._resident_identity: str | None = None
        self._voice: str | None = None
        self._narrating = False
        self._progress: dict[str, dict | None] = {}
        self._errors: dict[str, dict | None] = {}
        self._closed = False
        self._home_lock = None

    def _claim_home(self):
        """Do not let a second HTTP/stdio companion mutate shared runtimes."""
        if self._home_lock is not None:
            return
        import fcntl
        self.home.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = self.home / '.manager.lock'
        if path.is_symlink():
            raise ManagerError('UNSAFE_MODEL_DIRECTORY', 'The model-manager lock is a symbolic link.', 409)
        handle = path.open('a+')
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            handle.close()
            raise ManagerError('MODEL_HOME_BUSY', 'Another companion is using this model directory. Use that running companion or stop it before starting another.', 409)
        self._home_lock = handle

    def _spec(self, model_id: str) -> ModelSpec:
        if model_id not in self.specs:
            raise ManagerError('UNKNOWN_MODEL', 'Unknown model. Choose kokoro, qwen3-0.6b, or qwen3-1.7b.', 404)
        return self.specs[model_id]

    def _directory(self, model_id: str, *, create: bool = False) -> Path:
        self._spec(model_id)
        # Never follow a symlink when deleting or preparing managed model files.
        path = self.home / model_id
        if self.home.is_symlink() or path.is_symlink():
            raise ManagerError('UNSAFE_MODEL_DIRECTORY', 'The managed model directory is a symbolic link. Choose an app-owned directory in the companion settings.', 409)
        if path.exists():
            try:
                if json.loads((path / 'owner.json').read_text()) != OWNER:
                    raise ValueError('owner mismatch')
            except (OSError, ValueError):
                raise ManagerError('UNOWNED_MODEL_DIRECTORY', 'The model directory is not owned by Cadence. It will not be modified or removed.', 409)
        elif create:
            path.mkdir(parents=True, mode=0o700)
            (path / 'owner.json').write_text(json.dumps(OWNER))
        return path

    def _record(self, model_id: str) -> dict | None:
        try:
            path = self._directory(model_id)
            record = json.loads((path / 'installed.json').read_text())
            spec = self._spec(model_id)
            if record.get('schema') != MANAGER_SCHEMA or record.get('fingerprint') != fingerprint(spec) or record.get('id') != model_id:
                return None
            required = record.get('requiredFiles')
            if not isinstance(required, list) or not required:
                return None
            for item in required:
                relative = Path(item['path'])
                if relative.is_absolute() or '..' in relative.parts:
                    return None
                scope = item.get('scope', 'model')
                if scope not in ('model', 'runtime'):
                    return None
                base = path if scope == 'model' else self.home / '.runtimes'
                if base.is_symlink():
                    return None
                candidate = base / relative
                if not candidate.is_file() or candidate.stat().st_size != item['size'] or item['size'] <= 0:
                    return None
                # A venv's Python is normally a symlink to the bootstrap Python.
                # All other recorded paths must stay inside this installation.
                python_link = scope == 'runtime' and relative.as_posix() in ('tts/bin/python', 'aligner/bin/python', 'tts-cuda/bin/python', 'aligner-cuda/bin/python')
                if not python_link and not candidate.resolve().is_relative_to(base.resolve()):
                    return None
            return record
        except (OSError, ValueError, TypeError, KeyError, ManagerError):
            return None

    def _refresh_resident(self):
        if self._resident is not None and not self._resident.alive():
            model_id = self._resident_id
            self._resident.close()
            self._resident = self._resident_id = self._resident_identity = self._voice = None
            if model_id:
                self._errors[model_id] = {'code': 'RUNTIME_EXITED', 'message': 'The model runtime exited. Load it again; installed files are retained.'}

    def state(self, model_id: str) -> dict:
        with self._lock:
            spec = self._spec(model_id)
            self._refresh_resident()
            installed = self._record(model_id) is not None
            unsupported = self.supported(spec)
            job = self._job if self._job and self._job.model_id == model_id else None
            ready = self._resident_id == model_id and self._resident is not None and not job
            error = self._errors.get(model_id)
            if unsupported:
                state = 'unavailable'
                error = {'code': 'UNSUPPORTED_RUNTIME', 'message': unsupported}
            elif job:
                state = 'installing' if job.action == 'install' else 'loading'
            elif error:
                state = 'error'
            elif ready:
                state = 'ready'
            else:
                state = 'installed' if installed else 'not-installed'
            active = self._job
            return {
                'id': spec.id, 'name': spec.name, 'state': state,
                'installed': installed, 'ready': ready and not unsupported and not error,
                'progress': self._progress.get(model_id), 'error': error,
                'activeJob': {'id': active.id, 'model': active.model_id, 'action': active.action,
                              'cancellable': active.action in ('install', 'load')} if active else None,
                'runtime': 'native-pytorch', 'precision': spec.precision, 'device': spec.device,
                'revision': spec.revision, 'voices': list(spec.voices), 'voice': self._voice if ready else spec.default_voice,
                # Voice is a separate cache dimension. Do not relabel a live
                # worker's audio if companion files change before it unloads.
                'synthesisIdentity': self._resident_identity if self._resident_id == model_id else f'cadence-native-v1:{fingerprint(spec)}',
                'timing': spec.timing, 'requiresCompanion': True,
                'capabilities': {'install': not unsupported, 'load': installed and not unsupported,
                                 'unload': ready, 'remove': (self.home / model_id).exists(),
                                 'cancel': bool(job and job.action in ('install', 'load'))},
            }

    def catalog(self) -> dict:
        return {'models': [self.state(model_id) for model_id in self.specs],
                'managerVersion': MANAGER_SCHEMA, 'singleResidentModel': True, 'idleUnload': False}

    def _update(self, job: Job, progress: dict):
        with self._lock:
            if self._job is job:
                self._progress[job.model_id] = {key: progress.get(key) for key in ('phase', 'completed', 'total', 'unit', 'message')}

    def action(self, model_id: str, action: str, *, voice: str | None = None, precision: str | None = None,
               jobId: str | None = None) -> dict:
        with self._lock:
            spec = self._spec(model_id)
            if action not in ('install', 'load', 'unload', 'remove', 'cancel'):
                raise ManagerError('UNKNOWN_ACTION', 'Unknown model action.', 404)
            if self._closed:
                raise ManagerError('COMPANION_STOPPING', 'The companion is stopping.', 503)
            if precision is not None and precision != spec.precision:
                raise ManagerError('PRECISION_MISMATCH', f'This installation is explicitly configured for {spec.precision}. The companion will not change precision automatically.')
            voice = voice or spec.default_voice
            if voice not in spec.voices:
                raise ManagerError('UNKNOWN_VOICE', 'Choose a voice listed for this exact model.', 400)
            if action == 'cancel':
                if self._job and self._job.model_id == model_id:
                    if jobId is not None and jobId != self._job.id:
                        raise ManagerError('STALE_JOB', 'That model job has already ended. The newer job was not cancelled.')
                    if self._job.action not in ('install', 'load'):
                        raise ManagerError('NOT_CANCELLABLE', 'This cleanup operation is already finishing.')
                    self._job.cancel.set()
                    self._update(self._job, {'phase': 'cancelling', 'message': 'Stopping the model job. Completed cached files will be retained.'})
                return self.state(model_id)
            if self._job:
                if self._job.model_id == model_id and self._job.action == action:
                    return self.state(model_id)
                raise ManagerError('MODEL_BUSY', 'Another model job is running. Cancel it or wait for it to finish.')
            # A cancelled browser request may leave its native graph running.
            # Explicit cleanup stops that selected child process instead of
            # making the user wait or accidentally dispatching another Load.
            interrupt_selected = action in ('unload', 'remove') and self._resident_id == model_id
            if self._narrating and not interrupt_selected:
                raise ManagerError('MODEL_BUSY', 'Stop playback and wait for the current generation before changing the model runtime.')
            self._refresh_resident()
            if action in ('install', 'load') and (reason := self.supported(spec)):
                raise ManagerError('UNSUPPORTED_RUNTIME', reason, 503)
            if action == 'load' and self._record(model_id) is None:
                raise ManagerError('MODEL_NOT_INSTALLED', 'Install this model from the model manager before loading it.')
            if action in ('install', 'load') and self._resident_id == model_id and self._voice == voice:
                return self.state(model_id)
            if action == 'unload' and self._resident_id != model_id:
                self._errors[model_id] = None
                return self.state(model_id)
            self._directory(model_id)
            self._claim_home()
            if action == 'install':
                self._directory(model_id, create=True)
            self._errors[model_id] = None
            job = Job(model_id, action)
            self._job = job
            self._update(job, {'phase': action, 'message': f'{action.capitalize()} requested.'})
            job.thread = threading.Thread(target=self._perform, args=(job, spec, voice), daemon=True, name='cadence-model-job')
            job.thread.start()
            return self.state(model_id)

    def _stop_resident(self):
        with self._lock:
            resident = self._resident
            self._resident = self._resident_id = self._resident_identity = self._voice = None
        if resident is not None:
            resident.close()

    def _perform(self, job: Job, spec: ModelSpec, voice: str):
        runtime = None
        try:
            directory = self._directory(spec.id, create=job.action == 'install')
            if job.action in ('install', 'load') or self._resident_id == spec.id:
                self._stop_resident()
            if job.cancel.is_set():
                raise JobCancelled()
            if job.action == 'remove':
                if directory.exists():
                    shutil.rmtree(directory)
                self._update(job, {'phase': 'removed', 'message': "This model's files have been removed. Shared runtime files are retained."})
                return
            if job.action == 'unload':
                self._update(job, {'phase': 'unloaded', 'message': 'The runtime has stopped; installed files are retained.'})
                return
            old_record = self._record(spec.id)
            required = old_record['requiredFiles'] if old_record else None
            if job.action == 'install' and old_record is None:
                if self._installer is None:
                    from native_runtime import install_model
                    installer = install_model
                else:
                    installer = self._installer
                required = installer(spec, directory, job.cancel, lambda p: self._update(job, p))
            if job.cancel.is_set():
                raise JobCancelled()
            self._update(job, {'phase': 'initializing', 'message': 'Loading the selected model and checking fresh speech and word timing.'})
            synthesis_identity = f'cadence-native-v1:{fingerprint(spec)}'
            if self._runtime_factory is None:
                from native_runtime import NativeRuntime
                factory = NativeRuntime
            else:
                factory = self._runtime_factory
            runtime = factory(spec, directory, voice, job.cancel, lambda p: self._update(job, p))
            runtime.start()
            if not runtime.alive():
                raise ManagerError('RUNTIME_EXITED', 'The runtime stopped before it was ready.', 503)
            if job.cancel.is_set():
                raise JobCancelled()
            if job.action == 'install' and old_record is None:
                record = {'schema': MANAGER_SCHEMA, 'id': spec.id, 'fingerprint': fingerprint(spec),
                          'precision': spec.precision, 'revision': spec.revision,
                          'requiredFiles': required, 'verifiedAt': time.time()}
                staged = directory / 'installed.json.tmp'
                staged.write_text(json.dumps(record, indent=2))
                staged.replace(directory / 'installed.json')
                if self._record(spec.id) is None:
                    (directory / 'installed.json').unlink(missing_ok=True)
                    raise ManagerError('INSTALL_VERIFICATION_FAILED', 'The model installation is incomplete. Retry Install.', 503)
            with self._lock:
                if job.cancel.is_set() or self._closed:
                    raise JobCancelled()
                self._resident, self._resident_id, self._voice = runtime, spec.id, voice
                self._resident_identity = synthesis_identity
                runtime = None
            self._update(job, {'phase': 'ready', 'completed': 1, 'total': 1, 'unit': 'checks', 'message': 'Fresh speech and exact-source word timing checks passed.'})
        except JobCancelled:
            self._update(job, {'phase': 'cancelled', 'message': 'Cancelled. Completed files are retained for a later retry; no runtime is running.'})
        except Exception as exc:
            with self._lock:
                self._errors[spec.id] = {'code': getattr(exc, 'code', 'MODEL_JOB_FAILED'),
                                        'message': str(exc)[:1400] or 'The model job failed. Retry the operation.'}
        finally:
            if runtime is not None:
                runtime.close()
            with self._lock:
                if self._job is job:
                    self._job = None

    def narrate(self, body: dict) -> dict:
        with self._lock:
            spec = self._spec(body['model'])
            self._refresh_resident()
            if self._job or self._narrating:
                raise ManagerError('MODEL_BUSY', 'The model is busy. Wait for the current job before requesting another passage.', 429)
            if self._resident_id != spec.id or self._resident is None:
                raise ManagerError('MODEL_NOT_READY', 'Load this model in the model manager before playback. No model was installed or substituted.', 409)
            if body.get('voice', spec.default_voice) not in spec.voices:
                raise ManagerError('UNKNOWN_VOICE', 'Choose a voice listed for this exact model.', 400)
            self._narrating = True
            runtime = self._resident
            synthesis_identity = self._resident_identity
        try:
            return {**runtime.narrate(body), 'synthesisIdentity': synthesis_identity}
        finally:
            with self._lock:
                self._narrating = False

    def close(self):
        with self._lock:
            self._closed = True
            job = self._job
            if job:
                job.cancel.set()
        self._stop_resident()
        if job and job.thread and job.thread is not threading.current_thread():
            job.thread.join(timeout=4)
        if self._home_lock is not None and not (job and job.thread and job.thread.is_alive()):
            self._home_lock.close()
            self._home_lock = None


MANAGER = ModelManager()
atexit.register(MANAGER.close)
