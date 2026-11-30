#!/usr/bin/env python3
"""Reproduce pinned browser model assets; never downloads book audio."""
import hashlib
import argparse
import ast
import base64
import io
import json
import pathlib
import shutil
import struct
import tarfile
import tempfile
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
DEST = ROOT / 'public/models/kokoro'
MANIFEST = json.loads((ROOT / 'assets/models/kokoro/manifest.json').read_text())
BASE = f"https://huggingface.co/{MANIFEST['repository']}/resolve/{MANIFEST['revision']}/"
GRAPHS = {'kokoro-q8': 'onnx/model_quantized.onnx', 'kokoro-q8f16': 'onnx/model_q8f16.onnx'}
MISAKI_URL = 'https://registry.npmjs.org/misaki-js/-/misaki-js-0.1.0.tgz'
MISAKI_SHA512 = 'IYHxHGZhaiexNXLpuJt6t6sfneaJvyYftK/UKNeWuTBD1X3IHZp78hS+qrVaffqnifSSCZiYkKBYpEjtEYRs0g=='
MISAKI_FILES = {
    'gold': 'us_gold.json', 'silver': 'us_silver.json', 'tokenizer': 'spacy-tokenizer.json',
    'tagger': 'tagger.json', 'bartConfig': 'bart-us.json', 'bartWeights': 'bart-us.bin',
}


def digest(path):
    result = hashlib.sha256()
    with path.open('rb') as stream:
        for part in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(part)
    return result.hexdigest()


def local(asset):
    return ROOT / 'public' / asset['url'].lstrip('/')


def valid(asset):
    path = local(asset)
    return path.exists() and path.stat().st_size == asset['bytes'] and digest(path) == asset['sha256']


def download(remote, target, base=BASE):
    target.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(base + remote, timeout=120) as response, target.open('wb') as stream:
        shutil.copyfileobj(response, stream, 1024 * 1024)


def write_verified(asset, data):
    if len(data) != asset['bytes'] or hashlib.sha256(data).hexdigest() != asset['sha256']:
        raise RuntimeError(f"{asset['url']}: integrity check failed")
    path = local(asset)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def numpy_voice(raw):
    """Decode the official NPZ's float32 NPY member using only the standard library."""
    if raw[:6] != b'\x93NUMPY':
        raise RuntimeError('Kitten voice archive contains an invalid NPY member')
    version = tuple(raw[6:8])
    if version == (1, 0):
        size = struct.unpack('<H', raw[8:10])[0]
        start = 10
    elif version in ((2, 0), (3, 0)):
        size = struct.unpack('<I', raw[8:12])[0]
        start = 12
    else:
        raise RuntimeError(f'Unsupported NPY version: {version}')
    header = ast.literal_eval(raw[start:start + size].decode('utf-8'))
    if header.get('descr') != '<f4' or header.get('fortran_order') is not False or tuple(header.get('shape', ())) != (510, 256):
        raise RuntimeError('Kitten voice must be a little-endian float32 [510, 256] array')
    data = raw[start + size:]
    if len(data) != 510 * 256 * 4:
        raise RuntimeError('Kitten voice array has an invalid size')
    return data


def kitten_assets(frontend_only=False):
    entry = MANIFEST['models'].get('kitten-pico-en')
    if not entry:
        return
    source = entry['source']
    base = f"https://huggingface.co/{source['repository']}/resolve/{source['revision']}/"
    assets = entry['assets']
    with tempfile.TemporaryDirectory(prefix='cadence-kitten-') as temp:
        temp = pathlib.Path(temp)
        if not frontend_only and not all(valid(part) for part in entry['parts']):
            model = temp / 'model.onnx'
            download(source['file'], model, base)
            if model.stat().st_size != entry['bytes'] or digest(model) != entry['sha256']:
                raise RuntimeError('Kitten model integrity check failed')
            with model.open('rb') as stream:
                for part in entry['parts']:
                    write_verified(part, stream.read(part['bytes']))
                if stream.read(1):
                    raise RuntimeError('Kitten model shards did not consume the complete graph')
        for remote, asset in [('vocab.json', entry['tokenizer']), ('g2p/cmu_misaki_us.json', assets['cmu'])]:
            if not valid(asset):
                target = temp / pathlib.Path(remote).name
                download(remote, target, base)
                write_verified(asset, target.read_bytes())

        if any(not valid(assets[key]) for key in MISAKI_FILES):
            archive = temp / 'misaki-js.tgz'
            download(MISAKI_URL, archive, '')
            package = archive.read_bytes()
            if base64.b64encode(hashlib.sha512(package).digest()).decode('ascii') != MISAKI_SHA512:
                raise RuntimeError('Pinned misaki-js package integrity check failed')
            with tarfile.open(fileobj=io.BytesIO(package), mode='r:gz') as bundle:
                for key, name in MISAKI_FILES.items():
                    member = bundle.getmember(f'package/data/{name}')
                    if not member.isfile() or member.size != assets[key]['bytes']:
                        raise RuntimeError(f'misaki-js {name}: invalid archive member')
                    with bundle.extractfile(member) as stream:
                        write_verified(assets[key], stream.read())

        if not frontend_only and any(not valid(MANIFEST['voices'][name]) for name in entry['voiceIds']):
            archive = temp / 'voices_en.npz'
            download('voices_en.npz', archive, base)
            with zipfile.ZipFile(archive) as voices:
                for name in entry['voiceIds']:
                    write_verified(MANIFEST['voices'][name], numpy_voice(voices.read(f'{name}.npy')))
    print('Kitten English frontend verified.' if frontend_only else 'Kitten model, English frontend and four voice packs verified.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--frontend-only', action='store_true', help='Fetch pronunciation test assets without TTS models or voice packs.')
    args = parser.parse_args()
    if args.frontend_only:
        kitten_assets(frontend_only=True)
        return
    for name, graph in GRAPHS.items():
        entry = MANIFEST['models'][name]
        if all(valid(part) for part in entry['parts']):
            print(name, 'verified')
            continue
        with tempfile.TemporaryDirectory(prefix='cadence-model-') as temp:
            full = pathlib.Path(temp) / 'model.onnx'
            download(graph, full)
            if full.stat().st_size != entry['bytes'] or digest(full) != entry['sha256']:
                raise RuntimeError(f'{name}: model integrity check failed')
            with full.open('rb') as source:
                for part in entry['parts']:
                    target = local(part)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(source.read(part['bytes']))
                    if not valid(part):
                        raise RuntimeError(f'{name}: shard integrity check failed')
        print(name, 'downloaded and verified')
    assets = [('tokenizer.json', MANIFEST['tokenizer']), ('config.json', MANIFEST['config'])]
    assets += [(f'voices/{name}.bin', entry) for name, entry in MANIFEST['voices'].items()
               if entry['url'].startswith('/models/kokoro/')]
    for remote, entry in assets:
        if not valid(entry):
            download(remote, local(entry))
        if not valid(entry):
            raise RuntimeError(f'{remote}: integrity check failed')
    kitten_assets()
    print('Browser voice assets ready.')


if __name__ == '__main__':
    main()
