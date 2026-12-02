"""Fixed native installer/runtime protocol. Invoked by ModelManager, not a shell."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import sys
import threading
import time

os.environ['ORT_DISABLE_TELEMETRY'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
from model_catalog import (ALIGNER_REPOSITORY, ALIGNER_REVISION, VERIFIER_REPOSITORY,
                           VERIFIER_REVISION, VERIFIER_WEIGHTS_SHA256, selected_spec)
from diagnostics import diagnostic_text

PROTOCOL = 'cadence-native-v1'
OUTPUT = sys.stdout
CURRENT_PHASE = 'initializing'
CURRENT_COMPONENT = None


def emit(event: str, **data):
    global CURRENT_PHASE
    if event == 'progress':
        CURRENT_PHASE = data['progress'].get('phase', CURRENT_PHASE)
        data['progress'].setdefault('component', CURRENT_COMPONENT)
    OUTPUT.write(json.dumps({'protocol': PROTOCOL, 'event': event, **data}, ensure_ascii=False) + '\n')
    OUTPUT.flush()


def download_assets(model_id: str, directory: Path, component: str):
    emit('progress', progress={'phase': 'downloading', 'message': f'Resolving the pinned {component} snapshot.'})
    from huggingface_hub import HfApi, hf_hub_download
    spec = selected_spec(model_id)
    repository, revision = {
        'tts': (spec.repository, spec.revision),
        'aligner': (ALIGNER_REPOSITORY, ALIGNER_REVISION),
        'verifier': (VERIFIER_REPOSITORY, VERIFIER_REVISION),
    }[component]
    target = directory / 'assets' if component == 'tts' else directory.parent / '.runtimes' / f'{component}-assets'
    if target.is_symlink():
        raise ValueError('Refusing a symbolic-link model asset directory.')
    target.mkdir(parents=True, exist_ok=True)
    info = HfApi().model_info(repository, revision=revision, files_metadata=True, token=False)
    if info.sha != revision:
        raise ValueError('The repository did not resolve to the explicitly pinned revision.')
    if model_id == 'kokoro' and component == 'tts':
        names = {'config.json', 'kokoro-v1_0.pth', *(f'voices/{voice}.pt' for voice in spec.voices)}
        files = [item for item in info.siblings if item.rfilename in names]
        if {item.rfilename for item in files} != names:
            raise ValueError('The pinned Kokoro snapshot is missing a required model or voice file.')
    else:
        files = [item for item in info.siblings if item.rfilename.endswith(('.json', '.txt', '.safetensors'))]
        if not {'config.json', 'model.safetensors'}.issubset({item.rfilename for item in files}):
            raise ValueError('The pinned model snapshot is missing its config or weights.')
    required, checksums = [], []
    for index, item in enumerate(sorted(files, key=lambda f: f.rfilename)):
        relative = PurePosixPath(item.rfilename)
        if relative.is_absolute() or '..' in relative.parts:
            raise ValueError('An invalid asset path was returned by the model repository.')
        emit('progress', progress={'phase': 'downloading', 'completed': index, 'total': len(files),
                                  'unit': 'files', 'message': f'{component}: {item.rfilename}'})
        path = Path(hf_hub_download(repo_id=repository, filename=item.rfilename, revision=revision,
                                   local_dir=str(target), token=False))
        if not path.resolve().is_relative_to(target.resolve()):
            raise ValueError('A downloaded file was written outside the managed model directory.')
        size = path.stat().st_size
        if not size or item.size is not None and size != item.size:
            raise ValueError('A model asset is incomplete. Retry Install to resume its download.')
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for block in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(block)
        actual_hash = digest.hexdigest()
        lfs = item.lfs
        expected_hash = (lfs.get('sha256') if isinstance(lfs, dict) else getattr(lfs, 'sha256', None)) if lfs else None
        if (expected_hash and expected_hash != actual_hash) or (component == 'verifier' and item.rfilename == 'model.safetensors' and actual_hash != VERIFIER_WEIGHTS_SHA256):
            path.unlink(missing_ok=True)
            raise ValueError('A downloaded model asset failed its repository SHA-256 check. Retry Install.')
        base = directory if component == 'tts' else directory.parent / '.runtimes'
        required.append({'scope': 'model' if component == 'tts' else 'runtime',
                         'path': str(path.relative_to(base)), 'size': size})
        checksums.append({'file': item.rfilename, 'bytes': size, 'sha256': actual_hash})
        emit('progress', progress={'phase': 'verifying', 'completed': index + 1, 'total': len(files),
                                  'unit': 'files', 'message': f'Verified {component}: {item.rfilename}'})
    (target / 'cadence-assets.json').write_text(json.dumps({'repository': repository, 'revision': revision, 'files': checksums}, indent=2))
    emit('downloaded', result={'requiredFiles': required})


def serve(model_id: str, directory: Path, component: str, voice: str):
    spec = selected_spec(model_id)
    if voice not in spec.voices:
        raise ValueError('Unknown voice for this model.')
    # Imports, model output, warnings and progress cannot corrupt stdout protocol.
    with contextlib.redirect_stdout(sys.stderr):
        emit('progress', progress={'phase': 'initializing' if component == 'tts' else 'alignment',
                                  'message': 'Loading the selected runtime.'})
        if component == 'aligner':
            from aligner import AlignRequest, align_request
            from speech_adherence import verifier_assets
            emit('progress', progress={'phase': 'verifying', 'component': 'verifier',
                                      'message': 'Verifying the installed recovery speech model.'})
            verifier_assets()
            emit('progress', progress={'phase': 'alignment', 'component': 'aligner',
                                      'message': 'Checking source word timing.'})
            warmed = {'ready': True}
        else:
            from speech_engine import get_kokoro, get_qwen, synthesize_kokoro, synthesize_qwen
            if model_id == 'kokoro':
                get_kokoro(voice)
            else:
                get_qwen(model_id)
            emit('progress', progress={'phase': 'warming', 'message': 'Checking fresh speech.'})
            if model_id == 'kokoro':
                warmed = synthesize_kokoro('Ready to read.', voice)
            else:
                warmed = synthesize_qwen('Ready to read.', model_id, voice, '', 'English', warmup=True)
    emit('ready', result=warmed)
    for line in sys.stdin:
        request = None
        try:
            if len(line) > 45_000_000:
                raise ValueError('Native protocol request exceeds its size limit.')
            request = json.loads(line)
            body = request['body']
            began = time.monotonic()
            with contextlib.redirect_stdout(sys.stderr):
                if component == 'aligner' and request['operation'] == 'align':
                    result = align_request(AlignRequest(**body), progress=lambda value: emit('progress', progress=value))
                elif component == 'tts' and request['operation'] == 'narrate':
                    if body.get('model') != model_id or body.get('voice') not in spec.voices:
                        raise ValueError('This runtime cannot switch the explicitly selected model or use an unlisted voice.')
                    if not isinstance(body.get('text'), str) or not body['text'].strip() or len(body['text']) > 8000:
                        raise ValueError('The source text must contain 1–8000 characters.')
                    if model_id == 'kokoro':
                        result = synthesize_kokoro(body['text'], body['voice'])
                    else:
                        result = synthesize_qwen(body['text'], model_id, body['voice'], body.get('instruction', ''), body.get('language', 'English'))
                else:
                    raise ValueError('Unknown native operation.')
            result['generationSeconds'] = round(time.monotonic() - began, 3)
            emit('result', id=request['id'], result=result)
        except Exception as exc:
            # Do not include source-token snippets from arbitrary synthesis errors.
            preparation = isinstance(request, dict) and isinstance(request.get('body'), dict) and request['body'].get('_preparationCheck') is True
            detail = diagnostic_text(f'{type(exc).__name__}: {getattr(exc, "detail", exc)}', 3000) if preparation else None
            source_range = getattr(exc, 'source_range', None)
            code = getattr(exc, 'code', 'NATIVE_ALIGNMENT_FAILED' if component == 'aligner' else 'NATIVE_GENERATION_FAILED')
            if source_range:
                if code.startswith(('ADHERENCE_', 'VERIFIER_')):
                    reason = diagnostic_text(str(getattr(exc, 'detail', exc)), 2000)
                    detail = f'{reason} Source position: UTF-16 offsets {source_range["charStart"]}–{source_range["charEnd"]}.'
                else:
                    detail = f'Invalid word timing at source UTF-16 offsets {source_range["charStart"]}–{source_range["charEnd"]}. Retry this source position; no word was skipped or timing invented.'
            emit('error', id=request.get('id') if isinstance(request, dict) else None,
                 code=code,
                 phase='alignment' if component == 'aligner' else 'generation', diagnostics=detail,
                 component='verifier' if code.startswith(('ADHERENCE_', 'VERIFIER_')) else component,
                 sourceRange=source_range,
                 recoveryAttempts=getattr(exc, 'recovery_attempts', None),
                 message=detail or f'{type(exc).__name__}: The selected runtime could not generate valid audio and exact-source timings. No alternate model or estimated timing was substituted.')


def main():
    global CURRENT_COMPONENT
    original_parent = os.getppid()
    def stop_if_parent_exits():
        while True:
            time.sleep(1)
            if os.getppid() != original_parent:
                os._exit(1)
    threading.Thread(target=stop_if_parent_exits, daemon=True).start()
    parser = argparse.ArgumentParser()
    parser.add_argument('--download', action='store_true')
    parser.add_argument('--model', choices=('kokoro', 'qwen3-0.6b', 'qwen3-1.7b'), required=True)
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--component', choices=('tts', 'aligner', 'verifier'), required=True)
    parser.add_argument('--voice', default=None)
    args = parser.parse_args()
    CURRENT_COMPONENT = args.component
    try:
        if args.component != 'tts' and args.model == 'kokoro':
            raise ValueError('Kokoro uses its model duration output and does not install a Qwen aligner.')
        if args.component == 'verifier' and not args.download:
            raise ValueError('The speech verifier only runs during a bounded alignment recovery in the aligner process.')
        if args.download:
            with contextlib.redirect_stdout(sys.stderr):
                download_assets(args.model, args.directory, args.component)
        else:
            serve(args.model, args.directory, args.component, args.voice or selected_spec(args.model).default_voice)
    except Exception as exc:
        detail = diagnostic_text(f'{type(exc).__name__}: {getattr(exc, "detail", exc)}', 3000)
        code = getattr(exc, 'code', 'NATIVE_PREPARATION_FAILED')
        emit('error', code=code, message=detail[:1400], diagnostics=detail,
             phase=CURRENT_PHASE, component='verifier' if code.startswith(('ADHERENCE_', 'VERIFIER_')) else args.component)
        raise SystemExit(1)


if __name__ == '__main__':
    main()
