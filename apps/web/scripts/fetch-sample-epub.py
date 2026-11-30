#!/usr/bin/env python3
"""Restore the exact public EPUB fixture used by the reader demo."""
import hashlib
from pathlib import Path
import tempfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'public/samples/alice.epub'
URL = 'https://standardebooks.org/ebooks/lewis-carroll/alices-adventures-in-wonderland/john-tenniel/downloads/lewis-carroll_alices-adventures-in-wonderland_john-tenniel.epub?source=download'
SIZE = 18_598_964
SHA256 = 'f49c2908215e6f25280f3b00f8617d5cc16a181f12fb0079ebf5837ff6998891'

def matches(path):
    return path.is_file() and path.stat().st_size == SIZE and hashlib.sha256(path.read_bytes()).hexdigest() == SHA256

def main():
    if matches(OUT):
        print('Sample EPUB verified; no download needed.')
        return
    OUT.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=OUT.parent, suffix='.download', delete=False) as target:
            temporary = Path(target.name)
            request = urllib.request.Request(URL, headers={'User-Agent': 'Cadence sample fixture downloader'})
            with urllib.request.urlopen(request, timeout=60) as response:
                received = 0
                while chunk := response.read(1024 * 1024):
                    received += len(chunk)
                    if received > SIZE:
                        raise RuntimeError('The upstream sample has changed; no existing file was replaced.')
                    target.write(chunk)
        if not matches(temporary):
            raise RuntimeError('The sample failed its size/SHA-256 check; no existing file was replaced.')
        with zipfile.ZipFile(temporary) as archive:
            if archive.read('mimetype') != b'application/epub+zip':
                raise RuntimeError('The response is not the expected EPUB.')
        temporary.replace(OUT)
        print('Sample EPUB downloaded and verified.')
    finally:
        if temporary and temporary.exists():
            temporary.unlink()

if __name__ == '__main__':
    main()
