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
from model_catalog import ALIGNER_REPOSITORY, ALIGNER_REVISION, selected_spec

PROTOCOL = 'cadence-native-v1'
OUTPUT = sys.stdout


def emit(event: str, **data):
    OUTPUT.write(json.dumps({'protocol': PROTOCOL, 'event': event, **data}, ensure_ascii=False) + '\n')
    OUTPUT.flush()


def download_assets(model_id: str, directory: Path, component: str):
    from huggingface_hub import HfApi, hf_hub_download
    spec = selected_spec(model_id)
    repository = spec.repository if component == 'tts' else ALIGNER_REPOSITORY
    revision = spec.revision if component == 'tts' else ALIGNER_REVISION
    target = directory / 'assets' if component == 'tts' else directory.parent / '.runtimes' / 'aligner-assets'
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
        if expected_hash and expected_hash != actual_hash:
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
        if component == 'aligner':
            from aligner import AlignRequest, align
            warmed = {'ready': True}
        else:
            from speech_engine import synthesize_kokoro, synthesize_qwen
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
                    result = align(AlignRequest(**body))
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
            emit('error', id=request.get('id') if isinstance(request, dict) else None,
                 code='NATIVE_GENERATION_FAILED', message=f'{type(exc).__name__}: The selected runtime could not generate valid audio and exact-source timings. No alternate model or estimated timing was substituted.')


def main():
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
    parser.add_argument('--component', choices=('tts', 'aligner'), required=True)
    parser.add_argument('--voice', default=None)
    args = parser.parse_args()
    try:
        if args.component == 'aligner' and args.model == 'kokoro':
            raise ValueError('Kokoro uses its model duration output and does not install a Qwen aligner.')
        if args.download:
            with contextlib.redirect_stdout(sys.stderr):
                download_assets(args.model, args.directory, args.component)
        else:
            serve(args.model, args.directory, args.component, args.voice or selected_spec(args.model).default_voice)
    except Exception as exc:
        emit('error', code='NATIVE_PREPARATION_FAILED', message=f'{type(exc).__name__}: {str(getattr(exc, "detail", exc))[:1000]}')
        raise SystemExit(1)


if __name__ == '__main__':
    main()
