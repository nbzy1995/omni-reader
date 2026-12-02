#!/usr/bin/env python3
"""Restore the optional pinned EPUB, or publish local sample availability."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / 'assets/samples/manifest.json').read_text())
OUT = ROOT / 'public/samples' / MANIFEST['epub']['filename']
URL = MANIFEST['epub']['url']
SIZE = MANIFEST['epub']['bytes']
SHA256 = MANIFEST['epub']['sha256']

def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(chunk)
    return result.hexdigest()

def matches(path, size=SIZE, sha256=SHA256):
    return path.is_file() and path.stat().st_size == size and digest(path) == sha256

def availability(directory=OUT.parent, manifest=MANIFEST):
    result = {}
    for kind, fixture in manifest.items():
        path = directory / fixture['filename']
        ready = matches(path, fixture['bytes'], fixture['sha256'])
        result[kind] = {'available': ready}
        if not ready:
            result[kind]['reason'] = 'integrity' if path.exists() else 'missing'
    return result

def publish_availability(directory=OUT.parent, manifest=MANIFEST):
    directory.mkdir(parents=True, exist_ok=True)
    status = availability(directory, manifest)
    destination = directory / 'availability.json'
    text = json.dumps(status, indent=2) + '\n'
    if not destination.exists() or destination.read_text() != text:
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=directory, suffix='.download', delete=False) as handle:
                temporary = Path(handle.name)
                handle.write(text)
            temporary.replace(destination)
        finally:
            if temporary and temporary.exists():
                temporary.unlink()
    return status

def restore(out=OUT, url=URL, size=SIZE, sha256=SHA256):
    if matches(out, size, sha256):
        print('Sample EPUB verified; no download needed.')
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=out.parent, suffix='.download', delete=False) as target:
            temporary = Path(target.name)
            request = urllib.request.Request(url, headers={'User-Agent': 'Omni Reader optional sample downloader'})
            with urllib.request.urlopen(request, timeout=60) as response:
                received = 0
                while chunk := response.read(1024 * 1024):
                    received += len(chunk)
                    if received > size:
                        raise RuntimeError(
                            f'The upstream sample exceeds the pinned {size} bytes '
                            f'(received at least {received}); no existing file was replaced.'
                        )
                    target.write(chunk)
        if not matches(temporary, size, sha256):
            raise RuntimeError(
                f'The sample failed its size/SHA-256 check: expected {size} bytes / {sha256}; '
                f'received {temporary.stat().st_size} bytes / {digest(temporary)}. '
                'No existing file was replaced.'
            )
        with zipfile.ZipFile(temporary) as archive:
            if archive.read('mimetype') != b'application/epub+zip':
                raise RuntimeError('The response is not the expected EPUB.')
        temporary.replace(out)
        print('Sample EPUB downloaded and verified.')
    finally:
        if temporary and temporary.exists():
            temporary.unlink()

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--status', action='store_true', help='Verify local fixtures without downloading.')
    args = parser.parse_args()
    try:
        if not args.status:
            restore()
    except (OSError, RuntimeError, zipfile.BadZipFile, KeyError) as error:
        print(f'Optional sample EPUB unavailable: {error}', file=sys.stderr)
        print('Use the bundled Sample PDF/excerpt or open your own EPUB. The checksum was not changed.', file=sys.stderr)
        return 1
    finally:
        publish_availability()
    return 0

if __name__ == '__main__':
    raise SystemExit(main())
