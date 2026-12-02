#!/usr/bin/env python3
"""Build the native companion download from an explicit source allowlist."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    'README.md', 'bridge.py', 'aligner.py', 'speech_engine.py', 'speech_adherence.py',
    'model_catalog.py', 'model_manager.py', 'native_runtime.py', 'owned_process.py', 'diagnostics.py',
    'managed_worker.py', 'stdio_worker.py', 'model-provenance.json',
    'requirements.txt', 'requirements-kokoro.txt', 'requirements-qwen.txt',
    'requirements-aligner.txt', 'start-mac.command', 'bootstrap.py',
)


def main():
    paths = [ROOT.parent / 'companion' / name for name in FILES]
    paths.append(ROOT.parents[1] / 'LICENSE')
    for path in paths:
        if not path.is_file() or path.is_symlink():
            raise RuntimeError(f'Missing companion source: {path.name}')
    output = ROOT / 'public/downloads/cadence-local-bridge.zip'
    output.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(output, 'w', ZIP_DEFLATED, compresslevel=6) as archive:
        for path in paths:
            info = ZipInfo(f'cadence-local-bridge/{path.name}', date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (0o100000 | (path.stat().st_mode & 0o777)) << 16
            archive.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
    with ZipFile(output) as archive:
        if archive.testzip() is not None or len(archive.namelist()) != len(paths):
            raise RuntimeError('Companion archive verification failed')
    print(f'{output.name}: {len(paths)} source and license files, {output.stat().st_size:,} bytes')


if __name__ == '__main__':
    main()
