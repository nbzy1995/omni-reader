"""Opt-in real inference evidence. Writes PCM/timings; never substitutes an engine.

Run --help. This measures inference delivery, not actual browser playback. The
managed arm is the production companion. Other arms require separately installed
explicit runtimes and local, pinned model snapshots; they do not change the app.
"""
from __future__ import annotations

import argparse
import array
import base64
import hashlib
import importlib.metadata
import io
import json
import math
import os
from pathlib import Path
import platform
import re
import resource
import statistics
import subprocess
import sys
import threading
import time
import urllib.request
import urllib.parse
import wave

HERE = Path(__file__).resolve().parent
DEFAULT_PASSAGES = HERE.parent / 'web/tests/fixtures/speech-integrity.json'
MLX_REVISION = '03b461e13f5569d18df085974dd1ac067b2897ff'
SGLANG_REVISION = 'f1b67b297e08d879fd94cfb753bc95df3b677d95'
KITTEN_REVISION = '5802f6b956844919ecf210f4e55f4750a6ad7c6f'
MLX_CORE_LOCK = HERE / 'benchmarks/mlx-core-requirements.lock'
MLX_CORE_LOCK_SHA256 = 'f7bbad0c5b432525505b32b5d17aabc88d460f7a83f7561a07c35dc8a13d1b21'
MODEL_PINS = {
    'mlx-community/Kokoro-82M-bf16': ('a71e4d38b236d968966a2002c4c895dbd12b1c3c', 'bfloat16'),
    'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16': ('6415d95f88be018ff9e46813119dc3bc12261328', 'bfloat16'),
    'KittenML/kitten-tts-2-pico': ('a5632deac7d92f6178db814d933eba746a97f2dc', 'int8'),
}
STAGES = ('probe', 'short', 'sustained', 'legacy')
PROBE_PASSAGES = [{'id': 'ready-three-words',
                   'provenance': 'Authored public three-word probe; no prerecorded audio.',
                   'text': 'Ready to read.'}]


class BenchmarkLimitError(RuntimeError):
    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)

    def as_dict(self):
        return {'code': self.code, 'message': str(self)}


def pcm_report(wav: bytes) -> dict:
    with wave.open(io.BytesIO(wav)) as reader:
        rate, channels, frames = reader.getframerate(), reader.getnchannels(), reader.getnframes()
        if reader.getsampwidth() != 2 or channels != 1 or not frames:
            raise ValueError('Expected nonempty mono PCM16 WAV from the selected runtime.')
        samples = array.array('h', reader.readframes(frames))
    if sys.byteorder != 'little':
        samples.byteswap()
    if len(samples) != frames:
        raise ValueError('The WAV payload is truncated.')
    longest = run = 0
    first_signal = None
    spans = []
    for index, value in enumerate(samples):
        if abs(value / 32768) <= 0.0005:
            run += 1
        else:
            if first_signal is None:
                first_signal = index / rate
            if run >= rate / 4:
                spans.append({'start': (index - run) / rate, 'end': index / rate})
            longest = max(longest, run)
            run = 0
    longest = max(longest, run)
    if run >= rate / 4:
        spans.append({'start': (frames - run) / rate, 'end': frames / rate})
    return {'sampleRate': rate, 'frames': frames, 'durationSeconds': frames / rate,
            'peak': max(abs(value) for value in samples) / 32768,
            'rms': math.sqrt(sum((value / 32768) ** 2 for value in samples) / frames),
            'longestQuietSeconds': longest / rate, 'quietSpansAtLeast250ms': spans,
            'firstSignalSourceOffsetSeconds': first_signal,
            'quietThresholdAmplitude': 0.0005, 'sha256': hashlib.sha256(wav).hexdigest()}


def timing_report(source: str, timings: list | None, duration: float) -> dict:
    if not timings:
        return {'available': False, 'completeLexicalCoverage': None, 'spokenWordFidelity': 'not independently evaluated'}
    encoded = source.encode('utf-16-le')
    # An interval covering an entire sentence is lexical coverage but is not a
    # word timing. Keep internal apostrophes/numeric punctuation together while
    # treating joined prose punctuation (turned—slowly—and) as separate lexemes.
    words = list(re.finditer(r'\d+(?:[.:,]\d+)+|[^\W_]+(?:[\'’‘][^\W_]+)*', source, re.UNICODE))
    expected_words = [(len(source[:word.start()].encode('utf-16-le')) // 2,
                       len(source[:word.end()].encode('utf-16-le')) // 2) for word in words]
    cursor, previous = 0, 0.0
    try:
        if len(timings) != len(expected_words):
            raise ValueError('Word timing count does not match the exact source lexemes; passage coverage alone is not word alignment.')
        for item, (word_start, word_end) in zip(timings, expected_words):
            start, end = item['charStart'], item['charEnd']
            if type(start) is not int or type(end) is not int or not cursor <= start < end <= len(encoded) // 2:
                raise ValueError('Invalid/repeated source offsets.')
            if not start <= word_start < word_end <= end:
                raise ValueError('A timing does not cover exactly its complete source word.')
            if re.search(r'[^\W_]', encoded[start * 2:word_start * 2].decode('utf-16-le') +
                         encoded[word_end * 2:end * 2].decode('utf-16-le')):
                raise ValueError('A word interval spans additional source lexemes.')
            if re.search(r'[^\W_]', encoded[cursor * 2:start * 2].decode('utf-16-le')):
                raise ValueError('Uncovered lexical source text.')
            encoded[start * 2:end * 2].decode('utf-16-le')
            a, b = float(item['start']), float(item['end'])
            if not math.isfinite(a + b) or not previous <= a < b <= duration + 0.001:
                raise ValueError('Invalid, zero-length, or nonmonotonic word timing.')
            cursor, previous = end, a
        if re.search(r'[^\W_]', encoded[cursor * 2:].decode('utf-16-le')):
            raise ValueError('Uncovered final source text.')
        return {'available': True, 'completeLexicalCoverage': True, 'timingCount': len(timings),
                'spokenWordFidelity': 'forced/model timing does not prove pronunciation or absence of omissions'}
    except (ValueError, KeyError, TypeError, UnicodeDecodeError) as exc:
        return {'available': True, 'completeLexicalCoverage': False, 'error': str(exc)}


def wav_from_float(audio, sample_rate: int) -> bytes:
    import numpy as np
    data = np.asarray(audio, dtype=np.float32).reshape(-1)
    if not len(data) or not np.isfinite(data).all():
        raise ValueError('The selected runtime returned empty or nonfinite samples.')
    data = (np.clip(data, -1, 32767 / 32768) * 32768).astype('<i2')
    output = io.BytesIO()
    with wave.open(output, 'wb') as writer:
        writer.setnchannels(1); writer.setsampwidth(2); writer.setframerate(sample_rate)
        writer.writeframes(data.tobytes())
    return output.getvalue()


def process_tree_rss(processes: list[tuple[int, int, int]], roots: set[int], exclude: set[int] | None = None):
    """RSS is KiB from ps. Shared pages can be counted by more than one process."""
    if not roots or not roots.intersection(pid for pid, _, _ in processes):
        return None
    included = set(roots)
    while True:
        descendants = {pid for pid, parent, _ in processes if parent in included}
        if descendants.issubset(included):
            break
        included |= descendants
    return sum(rss * 1024 for pid, _, rss in processes if pid in included and pid not in (exclude or set()))


def local_server_pid(endpoint: str, pid: int | None) -> int | None:
    if pid is None:
        return None
    if urllib.parse.urlparse(endpoint).hostname not in ('localhost', '127.0.0.1', '::1'):
        raise ValueError('--server-pid measures this host only; use a loopback endpoint or leave server memory unmeasured.')
    if pid <= 0 or pid == os.getpid():
        raise ValueError('--server-pid must be the local inference server, not the benchmark client.')
    os.kill(pid, 0)
    return pid


class MemorySampler:
    """Sample process-tree RSS; not a measure of macOS system memory pressure."""
    def __init__(self, pid: int | None):
        self.pid, self.peak_bytes = pid, None
        self.samples, self.errors = 0, []
        self.last_sample_at = None
        self.done = threading.Event()
        self.thread = threading.Thread(target=self.run, daemon=True)

    def run(self):
        while not self.done.is_set():
            try:
                if self.pid is None:
                    return
                probe = subprocess.Popen(['ps', '-axo', 'pid=,ppid=,rss='], text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                try:
                    rows, errors = probe.communicate(timeout=3)
                except subprocess.TimeoutExpired:
                    probe.kill()
                    probe.communicate()
                    raise
                if probe.returncode:
                    raise RuntimeError(errors.strip())
                processes = [tuple(map(int, line.split())) for line in rows.splitlines() if len(line.split()) == 3]
                value = process_tree_rss(processes, {self.pid}, {probe.pid})
                if value is not None:
                    self.samples += 1
                    self.peak_bytes = max(self.peak_bytes or 0, value)
                    self.last_sample_at = time.monotonic()
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
                if len(self.errors) < 8:
                    self.errors.append(str(exc))
            self.done.wait(.25)

    def __enter__(self):
        if self.pid is not None:
            self.thread.start()
        return self

    def __exit__(self, *_):
        self.done.set()
        if self.thread.is_alive():
            self.thread.join(4)


class PcmDelivery:
    """Arrival of complete PCM16 frames, not HTTP headers or decoder callbacks."""
    def __init__(self, sample_rate=24000, on_first=None):
        self.sample_rate = sample_rate
        self.frames = 0
        self.first_frame = self.first_signal = None
        self.pending = b''
        self.events = []
        self.on_first = on_first

    def add(self, block: bytes, at: float):
        raw = self.pending + block
        complete = len(raw) - len(raw) % 2
        self.pending = raw[complete:]
        if not complete:
            return
        samples = array.array('h', raw[:complete])
        if sys.byteorder != 'little':
            samples.byteswap()
        first = self.first_frame is None
        if first:
            self.first_frame = at
        if self.first_signal is None and any(abs(value / 32768) > .0005 for value in samples):
            self.first_signal = at
        self.frames += len(samples)
        self.events.append({'atSeconds': at, 'audioFrames': len(samples), 'cumulativeAudioFrames': self.frames})
        if first and self.on_first is not None:
            self.on_first(at)


def pcm_wav(raw: bytes, rate: int = 24000) -> bytes:
    if not raw or len(raw) % 2:
        raise ValueError('The PCM16 transport is empty or ends inside a sample.')
    output = io.BytesIO()
    with wave.open(output, 'wb') as writer:
        writer.setnchannels(1); writer.setsampwidth(2); writer.setframerate(rate)
        writer.writeframes(raw)
    return output.getvalue()


def read_pcm_stream(response, started: float, *, clock=time.monotonic, sample_rate=24000,
                    max_audio_seconds=120, check=lambda: None, on_first=None):
    """read1 returns available body bytes without waiting for an arbitrary 20ms block."""
    tracker, chunks = PcmDelivery(sample_rate, on_first=on_first), []
    headers_at = clock() - started
    if not hasattr(response, 'read1'):
        raise ValueError('The HTTP response must support read1 for first-PCM delivery measurement.')
    content_type = response.headers.get('Content-Type', '').split(';')[0].strip().lower()
    if content_type and content_type not in ('audio/pcm', 'application/octet-stream'):
        raise ValueError(f'Expected streamed PCM16, received {content_type}; headers are not audio.')
    for header, expected in (('X-Sample-Rate', sample_rate), ('X-Channels', 1), ('X-Bit-Depth', 16)):
        declared = response.headers.get(header)
        if declared is not None and int(declared) != expected:
            raise ValueError(f'{header} differs from the explicit mono PCM16/{sample_rate}Hz transport; no conversion was applied.')
    size = 0
    while True:
        check()
        block = response.read1(65536)
        at = clock() - started
        if not block:
            break
        size += len(block)
        if size > sample_rate * 2 * max_audio_seconds:
            raise RuntimeError('The selected runtime exceeded the explicit audio-duration budget; request stopped, no model changed.')
        chunks.append(block)
        tracker.add(block, at)
    if tracker.pending:
        raise ValueError('Truncated PCM16 transport.')
    return pcm_wav(b''.join(chunks), sample_rate), tracker, headers_at


def delivered_wav(audio: bytes, at: float, on_first=None) -> PcmDelivery:
    with wave.open(io.BytesIO(audio)) as reader:
        if reader.getnchannels() != 1 or reader.getsampwidth() != 2:
            raise ValueError('Expected mono PCM16 WAV.')
        tracker = PcmDelivery(reader.getframerate(), on_first=on_first)
        tracker.add(reader.readframes(reader.getnframes()), at)
        return tracker


def summarize_requests(rows: list[dict]) -> dict:
    summary = {}
    for phase in ('first-request-after-load', 'first-observed-request', 'warmup', 'warm', 'sustained'):
        selected = [row for row in rows if row['phase'] == phase and row.get('acceptedForThroughput', True)]
        if not selected:
            continue
        seconds = sum(row['inferenceDeliverySeconds'] for row in selected)
        audio = sum(row['pcm']['durationSeconds'] for row in selected)
        latencies = [row['firstPcmDeliverySeconds'] for row in selected if row['firstPcmDeliverySeconds'] is not None]
        summary[phase] = {'requests': len(selected), 'totalDeliveredAudioSeconds': audio,
                          'totalInferenceDeliverySeconds': seconds, 'aggregateRealTimeFactor': seconds / audio,
                          'medianRequestRealTimeFactor': statistics.median(row['realTimeFactor'] for row in selected),
                          'medianFirstPcmDeliverySeconds': statistics.median(latencies) if latencies else None}
    return summary


def pinned_distribution(name: str, revision: str) -> dict:
    dist = importlib.metadata.distribution(name)
    direct = json.loads(dist.read_text('direct_url.json') or '{}')
    actual = direct.get('vcs_info', {}).get('commit_id')
    if actual != revision:
        raise RuntimeError(f'{name} must be installed from pinned commit {revision}; observed {actual or "unverified wheel"}. No runtime was changed.')
    return {'distribution': name, 'version': dist.version, 'gitRevision': actual}


def lock_marker_applies(marker: str) -> bool:
    # packaging is a pinned member of the MLX environment, not an additional
    # dependency of the service/bootstrap-only test environment.
    from packaging.markers import Marker
    return Marker(marker).evaluate()


def verify_locked_environment(path: Path, expected_sha256: str) -> dict:
    """Read-only runtime version gate; wheel authenticity belongs to hash-checked setup."""
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected_sha256:
        raise RuntimeError('The MLX dependency lock changed; this experiment requires a separately reviewed lock, not an implicit upgrade.')
    packages, mismatches = {}, []
    for line in raw.decode('utf-8').splitlines():
        if not line or line[0].isspace() or line.startswith('#'):
            continue
        requirement = re.fullmatch(r'([A-Za-z0-9_.-]+)==([A-Za-z0-9.+-]+)(?:\s*;\s*(.+))?',
                                   line.rstrip().removesuffix('\\').rstrip())
        if not requirement:
            raise RuntimeError('The benchmark lock must contain exact distribution versions.')
        name, expected, marker = requirement.groups()
        if marker and not lock_marker_applies(marker):
            continue
        try:
            observed = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            observed = None
        packages[name] = {'expected': expected, 'observed': observed}
        if observed != expected:
            mismatches.append(f'{name}: expected {expected}, observed {observed or "missing"}')
    if not packages or mismatches:
        raise RuntimeError('MLX benchmark dependencies do not match the reviewed lock: ' + '; '.join(mismatches) +
                           '. Prepare a separate benchmark environment using the hash-locked recipe; no packages were installed or changed.')
    return {'requirementsSha256': expected_sha256, 'packages': packages,
            'verificationScope': 'Installed distribution versions match the selected lock; install-time wheel hashes are verified by the explicit setup command.'}


def kokoro_frontend_preflight(model_path: Path, voice: str) -> dict:
    """Prevent the pinned English frontend from downloading spaCy or omitting its fallback."""
    versions = {}
    for name, expected in (('misaki', '0.9.4'), ('spacy', '3.8.7'), ('en-core-web-sm', '3.8.0'),
                           ('espeakng-loader', '0.2.4'), ('phonemizer-fork', '3.3.2')):
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
        if versions[name] != expected:
            raise RuntimeError(f'MLX Kokoro requires preinstalled {name}=={expected}; observed {versions[name] or "missing"}. Prepare the separate English frontend before measurement; no automatic download is permitted.')
    if voice != 'af_heart' or not (model_path / 'voices/af_heart.safetensors').is_file():
        raise RuntimeError('MLX Kokoro requires the exact snapshot-local af_heart voice. A cached/downloaded voice from another revision is not substituted.')
    import spacy
    if not spacy.util.is_package('en_core_web_sm'):
        raise RuntimeError('The installed English spaCy model is not discoverable; stop before Misaki can auto-download it.')
    from misaki.espeak import EspeakFallback
    fallback = EspeakFallback(british=False)
    words = fallback.backend.phonemize(['reading'])
    if not words or not isinstance(words[0], str) or not words[0].strip():
        raise RuntimeError('The English Espeak fallback is unavailable; the benchmark will not silently omit unknown words.')
    return {'versions': versions, 'localVoice': 'voices/af_heart.safetensors',
            'englishModelPreinstalled': True, 'espeakFallbackFunctional': True,
            'scope': 'Frontend availability only; this phonemizer check is not generated speech or source-adherence evidence.'}


def load_passages(path: Path, selected: list[str]) -> list[dict]:
    data = json.loads(path.read_text())
    passages = data.get('passages') if isinstance(data, dict) else data
    if not isinstance(passages, list):
        raise ValueError('Passages must be a JSON array or {passages: [...]} with id/text.')
    result = [item for item in passages if isinstance(item, dict) and isinstance(item.get('text'), str)
              and (not selected or item.get('id') in selected)
              and re.search(r'[^\W_]', item['text'], re.UNICODE)]
    if not result or selected and set(selected) != {item['id'] for item in result}:
        raise ValueError('A requested passage is missing or has no lexical text.')
    if any(not re.fullmatch(r'[a-zA-Z0-9_-]+', item.get('id', '')) for item in result):
        raise ValueError('Passage IDs must be safe filenames: letters, digits, underscores, hyphens.')
    return result


def stage_passages(stage: str, path: Path, selected: list[str]) -> list[dict]:
    if stage != 'legacy' and (path.resolve() != DEFAULT_PASSAGES.resolve() or selected):
        raise ValueError('Staged comparisons use the fixed public probes. Use --stage legacy for a custom passage experiment.')
    if stage == 'probe':
        return [dict(item) for item in PROBE_PASSAGES]
    return load_passages(path, selected)


def verify_snapshot(path: Path, revision: str) -> dict:
    """Check snapshot provenance and retain hashes; do not silently fetch main."""
    metadata = path / '.cache/huggingface/download/config.json.metadata'
    local_download = metadata.parent.is_dir()
    config_lines = metadata.read_text().splitlines() if metadata.is_file() else []
    recorded = (config_lines[0] if config_lines else None) if local_download else path.resolve().name
    if recorded != revision:
        raise ValueError('Local snapshot metadata does not match --revision; use hf download --revision with a local directory.')
    hashes = {}
    for candidate in sorted(path.rglob('*')):
        relative = candidate.relative_to(path)
        if candidate.is_file() and '.cache' not in relative.parts and '.git' not in relative.parts:
            if local_download:
                asset_metadata = path / '.cache/huggingface/download' / (relative.as_posix() + '.metadata')
                lines = asset_metadata.read_text().splitlines() if asset_metadata.is_file() else []
                if not lines or lines[0] != revision:
                    raise ValueError(f'Asset {relative.as_posix()} has missing or mismatched download revision metadata; this is not a verified single-revision local download.')
            digest = hashlib.sha256()
            with candidate.open('rb') as source:
                for block in iter(lambda: source.read(1024 * 1024), b''):
                    digest.update(block)
            hashes[relative.as_posix()] = {'bytes': candidate.stat().st_size, 'sha256': digest.hexdigest()}
    if not hashes or 'config.json' not in hashes:
        raise ValueError('The supplied snapshot has no model config/assets to verify.')
    return {'metadataRevision': recorded, 'provenanceScope': 'per-asset-local-download-metadata' if local_download else 'revision-named-snapshot-directory',
            'hashesIndependentlyMatchedToHub': False, 'files': hashes}


def post_json(url: str, body: dict, timeout=120):
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
    return urllib.request.urlopen(request, timeout=timeout)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', choices=STAGES, default='legacy',
                        help='Fixed public probe/short/sustained sources; use benchmark_mac.py for independently enforced stage budgets and gates.')
    parser.add_argument('--runtime', choices=('managed', 'mlx', 'kitten-onnx', 'http-pcm'), default='managed')
    parser.add_argument('--model', default='qwen3-0.6b')
    parser.add_argument('--voice', default=None)
    parser.add_argument('--precision', help='Required explicit label for non-managed arms; never converted by this script.')
    parser.add_argument('--revision', help='Required pinned model revision for non-managed arms.')
    parser.add_argument('--model-path', type=Path, help='Already downloaded local snapshot for MLX/Kitten.')
    parser.add_argument('--model-home', type=Path, help='Managed companion store; stop the app companion before using it.')
    parser.add_argument('--install', action='store_true', help='Explicitly permit production managed Install if needed.')
    parser.add_argument('--passages', type=Path, default=DEFAULT_PASSAGES)
    parser.add_argument('--passage', action='append', default=[])
    parser.add_argument('--repetitions', type=int, default=3)
    parser.add_argument('--warmup-repetitions', type=int, default=0, help='Additional unscored passage sweeps after the separately recorded first request.')
    parser.add_argument('--sustained-seconds', type=float, default=0, help='Run sequential fresh requests for this duration after warm sweeps; no artificial pauses.')
    parser.add_argument('--max-requests', type=int, default=60)
    parser.add_argument('--max-wall-seconds', type=float, default=600, help='Cooperative deadline; benchmark_mac.py additionally watches its child from a separate process.')
    parser.add_argument('--max-audio-seconds', type=float, default=120)
    parser.add_argument('--request-timeout', type=float, default=120)
    parser.add_argument('--first-pcm-timeout', type=float, default=0,
                        help='First complete sample deadline; 0 disables this direct-run gate. The Mac parent also enforces it while native inference blocks.')
    parser.add_argument('--runtime-revision', help='Record/verify the runtime source revision separately from model weights.')
    parser.add_argument('--seed', type=int, help='Explicit RNG seed; no cross-engine byte-equality assumption.')
    parser.add_argument('--streaming-interval', type=float, default=2, help='MLX Qwen streaming seconds; model/precision stay fixed.')
    parser.add_argument('--initial-codec-chunk-frames', type=int, default=5, help='Pinned native SGLang first chunk: 0–25; steady chunk remains its pinned default.')
    parser.add_argument('--max-new-tokens', type=int, default=2048, help='Explicit Qwen generation bound; a limit-truncated response fails the run.')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--endpoint', default='http://127.0.0.1:8000')
    parser.add_argument('--server-pid', type=int, help='Local HTTP server PID to measure, never a remote GPU PID.')
    parser.add_argument('--align-endpoint', help='Optional separately started Qwen forced-aligner HTTP endpoint.')
    args = parser.parse_args()
    if not 1 <= args.repetitions <= 20:
        parser.error('--repetitions must be between 1 and 20')
    if not 0 <= args.warmup_repetitions <= 10 or not 1 <= args.max_requests <= 500:
        parser.error('Warmup repetitions must be 0–10 and max requests 1–500.')
    if not 0 <= args.sustained_seconds <= 3600 or not 1 <= args.max_wall_seconds <= 7200 or not 0 < args.max_audio_seconds <= 600:
        parser.error('Use bounded durations: sustained 0–3600s, wall 1–7200s, audio 0–600s.')
    if not .08 <= args.streaming_interval <= 4 or not 0 <= args.initial_codec_chunk_frames <= 25 or not 1 <= args.max_new_tokens <= 4096:
        parser.error('Invalid explicit streaming/generation bound.')
    if not 0 < args.request_timeout <= 600 or args.seed is not None and not 0 <= args.seed < 2 ** 32:
        parser.error('Use request timeout 0–600s and an optional unsigned 32-bit seed.')
    if not 0 <= args.first_pcm_timeout <= args.request_timeout:
        parser.error('--first-pcm-timeout must be 0 (disabled) or at most --request-timeout.')
    if args.runtime != 'managed' and (not args.revision or not re.fullmatch(r'[0-9a-f]{40}', args.revision) or not args.precision or not args.voice):
        parser.error('Non-managed arms require explicit --voice, --precision, and a full 40-character --revision.')
    source_path = args.passages.resolve()
    passages = stage_passages(args.stage, source_path, args.passage)
    args.output.mkdir(parents=True, exist_ok=False)
    report = {'schema': 3, 'stage': args.stage, 'runtime': args.runtime, 'model': args.model, 'voice': args.voice,
              'platform': platform.platform(), 'machine': platform.machine(), 'python': platform.python_version(),
              'precision': args.precision, 'modelRevision': args.revision,
              'passagesSha256': hashlib.sha256(json.dumps(passages, sort_keys=True, ensure_ascii=False).encode()).hexdigest(),
              'passagesFileSha256': None if args.stage == 'probe' else hashlib.sha256(source_path.read_bytes()).hexdigest(),
              'passagesOrigin': 'built-in-three-word-probe' if args.stage == 'probe' else 'public-fixture' if args.stage != 'legacy' else 'selected-file',
              'sourcePassages': passages, 'speed': 1, 'requests': [], 'actualPlaybackUnderflows': None,
              'actualFirstAudiblePlaybackSeconds': None, 'actualFirstAlignedAudiblePlaybackSeconds': None,
              'runtimeRevision': args.runtime_revision,
              'runPlan': {'firstRequestRecordedSeparately': True, 'warmupRepetitions': args.warmup_repetitions,
                          'warmRepetitions': args.repetitions, 'sustainedSeconds': args.sustained_seconds,
                          'maximumRequests': args.max_requests, 'maximumWallSeconds': args.max_wall_seconds,
                          'maximumAudioSecondsPerRequest': args.max_audio_seconds, 'seed': args.seed,
                          'requestTimeoutSeconds': args.request_timeout,
                          'firstPcmTimeoutSeconds': args.first_pcm_timeout or None,
                          'maximumNewTokens': args.max_new_tokens,
                          'stage': args.stage},
              'limitations': ['Inference delivery is measured, not speaker output or browser playback.',
                              'Process-cold load does not flush the OS disk cache.',
                              'PCM energy and forced alignment do not establish all words were spoken correctly.']}
    report['benchmarkSha256'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    report['environmentVersions'] = {}
    for package in ('numpy', 'mlx', 'mlx-audio', 'kittenml', 'onnxruntime', 'torch', 'qwen-tts', 'transformers'):
        try:
            report['environmentVersions'][package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            pass
    manager, model, generate, memory = None, None, None, None
    events = (args.output / 'events.jsonl').open('w')
    def emit(data):
        data = {'monotonicSeconds': time.monotonic(), **data}
        events.write(json.dumps(data, ensure_ascii=False) + '\n'); events.flush()
        print(json.dumps(data, ensure_ascii=False), flush=True)
    run_started = time.monotonic()
    def check_budget():
        if time.monotonic() - run_started > args.max_wall_seconds:
            raise RuntimeError('The benchmark wall-time budget was exceeded. No engine or precision was changed.')
    request_started = None
    first_pcm_at = None
    def checkpoint():
        temporary = args.output / 'report.pending.json'
        temporary.write_text(json.dumps(report, indent=2, ensure_ascii=False))
        temporary.replace(args.output / 'report.json')
    def check_request_budget():
        check_budget()
        if request_started is None:
            return
        elapsed = time.monotonic() - request_started
        if elapsed > args.request_timeout:
            raise BenchmarkLimitError('REQUEST_TIMEOUT', 'The request exceeded its explicit deadline; no response is accepted as complete.')
        if args.first_pcm_timeout and first_pcm_at is None and elapsed > args.first_pcm_timeout:
            raise BenchmarkLimitError('FIRST_PCM_TIMEOUT', 'No complete PCM sample arrived before the explicit first-PCM deadline. Headers and ready state are not audio.')
    def first_pcm_observed(at):
        nonlocal first_pcm_at
        first_pcm_at = at
        report['pendingRequest'].update({'firstPcmDeliverySeconds': first_pcm_at,
                                         'phase': 'generation', 'completeWavRetained': False})
        emit({'event': 'pcm-first', 'requestElapsedSeconds': first_pcm_at,
              'monotonicSeconds': request_started + at, 'actualAudiblePlayback': False})
        checkpoint()
        if args.first_pcm_timeout and first_pcm_at > args.first_pcm_timeout:
            raise BenchmarkLimitError('FIRST_PCM_TIMEOUT', 'The first complete PCM sample arrived after its explicit deadline; the stage did not pass.')
        check_request_budget()
    def load_started():
        emit({'event': 'runtime-load-start'})
        checkpoint()
    try:
        measured_pid = local_server_pid(args.endpoint, args.server_pid) if args.runtime == 'http-pcm' else os.getpid()
        report['memoryMeasurement'] = {
            'pid': measured_pid, 'scope': 'local-server-process-tree' if args.runtime == 'http-pcm' else 'benchmark-runtime-and-managed-child-processes',
            'available': measured_pid is not None, 'sampleIntervalSeconds': .25,
            'notes': 'Sum of sampled process RSS; shared pages may be counted more than once. Not physical footprint, GPU allocation, or macOS system memory pressure.',
        }
        with MemorySampler(measured_pid) as memory:
            began = time.monotonic()
            if args.runtime == 'managed':
                load_started()
                from model_manager import ModelManager
                manager = ModelManager(args.model_home)
                state = manager.state(args.model)
                if args.precision is not None and args.precision != state['precision']:
                    raise RuntimeError(f'Requested precision {args.precision} does not match the configured {state["precision"]}; no setting was changed.')
                if args.revision is not None and args.revision != state['revision']:
                    raise RuntimeError('Requested revision does not match the fixed managed catalog; no model was changed.')
                report.update({'modelRevision': state['revision'], 'precision': state['precision'], 'device': state['device'],
                               'voice': args.voice or state['voice'], 'synthesisIdentity': state['synthesisIdentity']})
                action = 'load' if state['installed'] else 'install'
                if action == 'install' and not args.install:
                    raise RuntimeError('This model needs Install. Pass --install explicitly or prepare it in the app first.')
                state = manager.action(args.model, action, voice=report['voice'])
                previous = None
                while state['activeJob']:
                    check_budget()
                    key = json.dumps({'state': state['state'], 'error': state['error'],
                                      'progress': {k: v for k, v in (state.get('progress') or {}).items() if k != 'elapsedSeconds'}}, sort_keys=True)
                    if key != previous:
                        emit({'elapsedSeconds': time.monotonic() - began, 'state': state})
                        previous = key
                    time.sleep(.5)
                    state = manager.state(args.model)
                emit({'elapsedSeconds': time.monotonic() - began, 'state': state})
                if not state['ready']:
                    report['failure'] = state.get('error') or state
                    raise RuntimeError('Managed preparation did not become Ready. See events.jsonl and report.json.')
                report['loadToReadySeconds' if action == 'load' else 'installAndLoadToReadySeconds'] = time.monotonic() - began
                report['loadIncludesFreshWarmupAndAlignment'] = True
                report['firstRequestCacheState'] = 'Production managed load already performs its warmup; no generated benchmark audio cache.'
                def generate(text):
                    start = request_started
                    result = manager.narrate({'model': args.model, 'voice': report['voice'], 'text': text, 'language': 'English', 'instruction': ''})
                    result['encodedResponseSeconds'] = time.monotonic() - start
                    audio = base64.b64decode(result.pop('audioBase64'), validate=True)
                    elapsed = time.monotonic() - start
                    result['deliveryObservation'] = 'Full production response, including its internal alignment. Earlier internally generated PCM is not exposed by this API.'
                    return audio, result, delivered_wav(audio, elapsed, on_first=first_pcm_observed), {'httpHeadersSeconds': None}
            elif args.runtime in ('mlx', 'kitten-onnx'):
                if not args.model_path or not args.model_path.is_dir():
                    raise RuntimeError('Supply a downloaded pinned snapshot with --model-path. This arm never downloads or changes models.')
                os.environ['HF_HUB_OFFLINE'] = '1'
                os.environ['TRANSFORMERS_OFFLINE'] = '1'
                config = json.loads((args.model_path / 'config.json').read_text())
                if MODEL_PINS.get(args.model) != (args.revision, args.precision):
                    raise RuntimeError('The selected model/precision/revision does not match this benchmark arm pin. No model was changed.')
                checking = time.monotonic()
                report['snapshot'] = verify_snapshot(args.model_path, args.revision)
                report['snapshotHashingSeconds'] = time.monotonic() - checking
                report['snapshotVerificationReadsModelFilesBeforeLoad'] = True
                began = time.monotonic()
                load_started()
                if args.runtime == 'mlx':
                    if sys.platform != 'darwin' or platform.machine().lower() != 'arm64':
                        raise RuntimeError('The Apple Silicon MLX benchmark arm must run on the target arm64 Mac.')
                    report['lockedPythonEnvironment'] = verify_locked_environment(MLX_CORE_LOCK, MLX_CORE_LOCK_SHA256)
                    if 'Kokoro' in args.model:
                        report['englishFrontendPreflight'] = kokoro_frontend_preflight(args.model_path, args.voice)
                    import mlx.core as mx
                    from mlx.utils import tree_flatten
                    from mlx_audio.tts.utils import load_model
                    if args.model not in ('mlx-community/Kokoro-82M-bf16', 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16') or args.precision != 'bfloat16' or config.get('quantization'):
                        raise RuntimeError('This arm requires the explicit unquantized bf16 Kokoro82M or Qwen0.6B CustomVoice snapshot; no implicit model/precision conversion.')
                    if args.runtime_revision and args.runtime_revision != MLX_REVISION:
                        raise RuntimeError('The MLX runtime revision differs from the reviewed pin.')
                    report['runtimeProvenance'] = pinned_distribution('mlx-audio', MLX_REVISION)
                    report['runtimeRevision'] = MLX_REVISION
                    report['runtimeVersion'] = report['runtimeProvenance']['version']
                    report['mlxVersion'] = importlib.metadata.version('mlx')
                    mx.reset_peak_memory()
                    model = load_model(str(args.model_path))
                    mx.eval(model.parameters())
                    report['parameterDtypes'] = sorted({str(value.dtype) for _, value in tree_flatten(model.parameters())})
                    report['quantizationConfig'] = config.get('quantization')
                    report['streamingIntervalSeconds'] = args.streaming_interval
                    def stream(text):
                        if 'Qwen3-TTS' in args.model:
                            if args.seed is not None:
                                mx.random.seed(args.seed)
                            return model.generate_custom_voice(text=text, speaker=args.voice, language='English', stream=True,
                                                               streaming_interval=args.streaming_interval, max_tokens=args.max_new_tokens)
                        if 'Kokoro' in args.model:
                            return model.generate(text=text, voice=args.voice, speed=1.0, lang_code='a')
                        raise RuntimeError('This benchmark supports explicit MLX Kokoro or Qwen CustomVoice only; no fallback.')
                else:
                    if args.precision != 'int8' or args.model != 'KittenML/kitten-tts-2-pico' or config.get('type') != 'KITTEN2_TINY':
                        raise RuntimeError('The compatible Kitten arm requires the exact Pico model, int8 weights and KITTEN2_TINY config.')
                    manifest = json.loads((HERE.parent / 'web/assets/models/kokoro/manifest.json').read_text())
                    entry = manifest['models']['kitten-pico-en']
                    graph = report['snapshot']['files'].get(entry['source']['file'], {})
                    if args.revision != entry['source']['revision'] or graph.get('sha256') != entry['sha256']:
                        raise RuntimeError('The native Kitten graph differs from the browser manifest; comparison rejected.')
                    import numpy as np
                    with np.load(args.model_path / 'voices_en.npz', allow_pickle=False) as voices:
                        selected_voice = np.asarray(voices[args.voice.lower()], dtype='<f4')
                    voice_hash = hashlib.sha256(selected_voice.tobytes()).hexdigest()
                    if voice_hash != manifest['voices'].get(args.voice.lower(), {}).get('sha256'):
                        raise RuntimeError('The native Kitten voice pack differs from the browser manifest; comparison rejected.')
                    report['browserGraphAndVoiceMatch'] = True
                    from kittenml import KittenTTS
                    if args.runtime_revision and args.runtime_revision != KITTEN_REVISION:
                        raise RuntimeError('The Kitten runtime revision differs from the reviewed pin.')
                    report['runtimeProvenance'] = pinned_distribution('kittenml', KITTEN_REVISION)
                    report['runtimeRevision'] = KITTEN_REVISION
                    report['runtimeVersion'] = importlib.metadata.version('onnxruntime')
                    report['kittenPackageVersion'] = importlib.metadata.version('kittenml')
                    model = KittenTTS(str(args.model_path), backend='onnx', device='cpu', weights='int8')
                    def stream(text):
                        return model.generate_stream(text, voice=args.voice, language='en', speed=1.0)
                report['processColdModelLoadSeconds'] = time.monotonic() - began
                def generate(text):
                    import numpy as np
                    start, pieces = request_started, []
                    rate = getattr(model, 'sample_rate', 24000)
                    tracker = PcmDelivery(rate, on_first=first_pcm_observed)
                    generated_tokens = 0
                    for chunk in stream(text):
                        check_request_budget()
                        data = chunk.audio if hasattr(chunk, 'audio') else chunk
                        if args.runtime == 'mlx':
                            mx.eval(data)
                        materialized = np.asarray(data, dtype=np.float32).reshape(-1)
                        if not len(materialized):
                            continue
                        chunk_rate = getattr(chunk, 'sample_rate', rate)
                        if chunk_rate != rate:
                            raise RuntimeError('The runtime changed sample rate between chunks; no implicit resampling.')
                        if not np.isfinite(materialized).all():
                            raise RuntimeError('The runtime returned nonfinite PCM.')
                        pieces.append(materialized)
                        pcm = (np.clip(materialized, -1, 32767 / 32768) * 32768).astype('<i2').tobytes()
                        observed_at = time.monotonic() - start
                        tracker.add(pcm, observed_at)
                        generated_tokens += getattr(chunk, 'token_count', 0) or 0
                        if tracker.frames > rate * args.max_audio_seconds:
                            raise RuntimeError('The explicit audio-duration budget was exceeded; no truncated run is accepted.')
                    if not pieces:
                        raise RuntimeError('No audio chunks returned.')
                    return wav_from_float(np.concatenate(pieces), rate), {
                        'timings': None, 'timing': 'unavailable', 'sourceText': text,
                        'sourceEcho': 'Harness input; this generation API does not echo or independently recognize source text.',
                        'deliveryObservation': 'Materialized runtime PCM chunks; no output device or live source alignment is connected.',
                        'generationLimitReached': 'Qwen3-TTS' in args.model and generated_tokens >= args.max_new_tokens,
                        'observedGeneratedTokens': generated_tokens,
                    }, tracker, {'httpHeadersSeconds': None}
            else:
                load_started()
                report['serverColdLoadSeconds'] = None
                report['serverModelIdentity'] = 'Request assertion; start the server with an enforcing --model-name and retain its launch manifest.'
                report['serverMemoryMeasured'] = bool(args.server_pid)
                report['serverLocation'] = 'loopback' if urllib.parse.urlparse(args.endpoint).hostname in ('localhost', '127.0.0.1', '::1') else 'remote'
                report['limitations'].append('HTTP first PCM means the first complete 16-bit body sample observed using read1; transport and client scheduling are included. Header arrival and actual playback are separate.')
                report['initialCodecChunkFrames'] = args.initial_codec_chunk_frames
                def generate(text):
                    start = request_started
                    body = {
                        'model': args.model, 'input': text, 'voice': args.voice, 'language': 'English',
                        'stream': True, 'response_format': 'pcm', 'speed': 1.0,
                        'initial_codec_chunk_frames': args.initial_codec_chunk_frames,
                        'max_new_tokens': args.max_new_tokens,
                    }
                    if args.seed is not None:
                        body['seed'] = args.seed
                    with post_json(args.endpoint.rstrip('/') + '/v1/audio/speech', {
                        **body,
                    }, timeout=args.request_timeout) as response:
                        audio, tracker, headers_at = read_pcm_stream(response, start, max_audio_seconds=args.max_audio_seconds,
                                                                    check=check_request_budget, on_first=first_pcm_observed)
                        finish = response.headers.get('X-Finish-Reason')
                        declared = {name: response.headers.get(name) for name in
                                    ('X-Sample-Rate', 'X-Channels', 'X-Bit-Depth', 'X-SGLang-Omni-Speech-Id')}
                    return audio, {'timings': None, 'timing': 'unavailable', 'sourceText': text, 'finishReason': finish,
                                   'truncationIndependentlyExcluded': False,
                                   'sourceEcho': 'Harness request input; raw PCM EOF does not prove source completion.'}, tracker, {
                                       'httpHeadersSeconds': headers_at, 'declaredHeaders': declared,
                                       'interpretedFormat': 'Mono little-endian PCM16, 24000 Hz; rejected if declared headers conflict.'}
            report['runtimeEnvironmentVersions'] = dict(sorted((dist.metadata['Name'], dist.version)
                                                               for dist in importlib.metadata.distributions()
                                                               if dist.metadata.get('Name')))
            emit({'event': 'runtime-load-ready', 'loadIncludesFreshWarmupAndAlignment': args.runtime == 'managed',
                  'runtimeMeasuredInThisProcess': args.runtime != 'http-pcm'})
            checkpoint()
            def perform(passage, phase, repetition):
                nonlocal request_started, first_pcm_at
                check_budget()
                if len(report['requests']) >= args.max_requests:
                    raise RuntimeError('The explicit request-count budget was reached before the run plan finished.')
                began = time.monotonic()
                request_started, first_pcm_at = began, None
                report['pendingRequest'] = {'id': passage['id'], 'sourceText': passage['text'], 'phase': 'waiting-for-pcm',
                                            'requestPhase': phase, 'repetition': repetition,
                                            'firstPcmDeliverySeconds': None, 'completeWavRetained': False,
                                            'actualAudiblePlayback': False,
                                            'limits': 'An observed PCM sample is not retained complete speech, validated alignment or output-device playback.'}
                checkpoint()
                emit({'event': 'request-start', 'phase': phase, 'id': passage['id'], 'repetition': repetition,
                      'monotonicSeconds': began})
                audio, result, delivery, transport = generate(passage['text'])
                inference_seconds = time.monotonic() - began
                stem = f'{phase}-{passage["id"]}-{repetition}'
                # Retain completed generation before a separate aligner can
                # block. This is diagnostic PCM, never a playback-ready claim.
                signal = pcm_report(audio)
                (args.output / f'{stem}.wav').write_bytes(audio)
                report['pendingRequest'].update({'completeWavRetained': True, 'wavFile': f'{stem}.wav',
                                                 'wavSha256': signal['sha256'], 'alignmentValidated': False,
                                                 'sourceCompletionIndependentlyVerified': None})
                checkpoint()
                check_request_budget()
                emit({'event': 'request-audio-complete', 'requestElapsedSeconds': inference_seconds})
                if result.get('sourceText') != passage['text']:
                    raise RuntimeError('The runtime returned a different source string.')
                align_seconds = None
                alignment_mode = 'reported-in-runtime-response' if result.get('timings') else 'unavailable'
                if args.align_endpoint and not result.get('timings'):
                    align_started = time.monotonic()
                    report['pendingRequest']['phase'] = 'alignment'
                    checkpoint()
                    emit({'event': 'alignment-start'})
                    with post_json(args.align_endpoint.rstrip('/') + '/align', {
                        'text': passage['text'], 'language': 'English', 'audioBase64': base64.b64encode(audio).decode(),
                    }, timeout=args.request_timeout) as response:
                        alignment = json.load(response)
                    align_seconds = time.monotonic() - align_started
                    check_request_budget()
                    emit({'event': 'alignment-finish', 'alignmentSeconds': align_seconds})
                    if alignment.get('sourceText', passage['text']) != passage['text']:
                        raise RuntimeError('The alignment response changed the original source string.')
                    result.update(alignment)
                    alignment_mode = 'separate-endpoint-after-generation'
                coverage = timing_report(passage['text'], result.get('timings'), signal['durationSeconds'])
                has_signal = signal['firstSignalSourceOffsetSeconds'] is not None
                aligned_ready = time.monotonic() - began if coverage.get('completeLexicalCoverage') is True and has_signal else None
                row = {
                    'id': passage['id'], 'phase': phase, 'repetition': repetition,
                    'sourceText': passage['text'], 'sourceSha256': hashlib.sha256(passage['text'].encode()).hexdigest(),
                    'warm': phase in ('warm', 'sustained'),
                    'inferenceDeliverySeconds': inference_seconds, 'separateAlignmentSeconds': align_seconds,
                    'alignmentMode': alignment_mode,
                    'firstPcmDeliverySeconds': delivery.first_frame,
                    'firstSignalDeliverySeconds': delivery.first_signal,
                    'firstAlignedPcmReadySeconds': aligned_ready,
                    'timeToFirstAudioDeliverySeconds': delivery.first_frame,
                    'firstPcmGeneratedInsideRuntimeSeconds': None,
                    'actualFirstAudiblePlaybackSeconds': None,
                    'actualFirstAlignedAudiblePlaybackSeconds': None,
                    'actualPlaybackUnderflows': None,
                    'sourceCompletionIndependentlyVerified': None,
                    'realTimeFactor': inference_seconds / signal['durationSeconds'],
                    'generationPlusAlignmentRealTimeFactor': aligned_ready / signal['durationSeconds'] if aligned_ready is not None else None,
                    'pcm': signal, 'timingCoverage': coverage, 'result': result, 'delivery': delivery.events,
                    'transport': transport,
                }
                row['acceptedForThroughput'] = (has_signal and result.get('finishReason') != 'length'
                                               and not result.get('generationLimitReached')
                                               and coverage.get('completeLexicalCoverage') is not False
                                               and signal['durationSeconds'] <= args.max_audio_seconds)
                # Report serialization is outside generation/alignment work.
                # The early diagnostic WAV write above is included in time to
                # alignment readiness, but not in inference delivery seconds.
                (args.output / f'{stem}.json').write_text(json.dumps(row, indent=2, ensure_ascii=False))
                report['requests'].append(row)
                report['summaryByPhase'] = summarize_requests(report['requests'])
                checkpoint()
                emit({key: row[key] for key in ('id', 'phase', 'repetition', 'firstPcmDeliverySeconds', 'firstAlignedPcmReadySeconds', 'realTimeFactor', 'timingCoverage')})
                if not has_signal or result.get('finishReason') == 'length' or result.get('generationLimitReached'):
                    raise RuntimeError('Silent/near-silent or generation-limit-truncated output; retained for diagnosis, not a passing benchmark.')
                if coverage.get('completeLexicalCoverage') is False:
                    raise RuntimeError('Returned alignment does not cover the exact source. The PCM and rejected timings were retained.')
                if signal['durationSeconds'] > args.max_audio_seconds:
                    raise RuntimeError('The generated audio exceeded the explicit per-request duration budget.')
                check_request_budget()
                emit({'event': 'request-finish', 'id': passage['id'], 'phase': phase,
                      'repetition': repetition, 'requestElapsedSeconds': time.monotonic() - began})
                request_started = None
                report['pendingRequest'] = None
                checkpoint()

            first_phase = 'first-observed-request' if args.runtime == 'http-pcm' else 'first-request-after-load'
            perform(passages[0], first_phase, 1)
            for repetition in range(args.warmup_repetitions):
                for passage in passages:
                    perform(passage, 'warmup', repetition + 1)
            for repetition in range(args.repetitions):
                for passage in passages:
                    perform(passage, 'warm', repetition + 1)
            sustained_started = time.monotonic()
            sustained_requests = 0
            while time.monotonic() - sustained_started < args.sustained_seconds:
                perform(passages[sustained_requests % len(passages)], 'sustained', sustained_requests + 1)
                sustained_requests += 1
            report['sustainedWallSeconds'] = time.monotonic() - sustained_started if sustained_requests else None
            sustained_audio = sum(row['pcm']['durationSeconds'] for row in report['requests']
                                  if row['phase'] == 'sustained' and row['acceptedForThroughput'])
            report['sustainedWholeLoopRealTimeFactor'] = report['sustainedWallSeconds'] / sustained_audio if sustained_audio else None
            report['sustainedWholeLoopIncludes'] = 'Sequential inference, optional alignment, metric calculation, and retained evidence I/O; no playback.'
            report['sampledProcessTreePeakRssBytes'] = memory.peak_bytes
            if args.runtime == 'mlx':
                report['mlxPeakAllocatedBytes'] = mx.get_peak_memory()
            report['passedSignalChecks'] = True
            return 0
    except Exception as exc:
        details = exc.as_dict() if hasattr(exc, 'as_dict') else {'message': str(exc)}
        report['failed'] = {'type': type(exc).__name__, **details}
        emit({'failure': report['failed']})
        return 1
    finally:
        if memory is not None:
            report['sampledProcessTreePeakRssBytes'] = memory.peak_bytes
            report['memoryMeasurement'].update({'samples': memory.samples, 'errors': memory.errors})
        if manager:
            manager.close()
        report['maxRssSelfBytes'] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == 'darwin' else 1024)
        report['maxRssLargestReapedChildBytes'] = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss * (1 if sys.platform == 'darwin' else 1024)
        checkpoint()
        events.close()


if __name__ == '__main__':
    raise SystemExit(main())
