"""Bounded, opt-in native comparison on an M1 Pro/16 GiB Mac.

This runner never installs, converts, changes or falls back to another model.
It owns only the benchmark processes it starts. A resource-budget stop is not a
model-quality result. Actual audible playback remains outside this harness.
"""
from __future__ import annotations

import argparse
from dataclasses import asdict
from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
import socket
import subprocess
import sys
import time
import urllib.request

from benchmark import (HERE, DEFAULT_PASSAGES, MemorySampler, MODEL_PINS, MLX_REVISION,
                       SGLANG_REVISION, KITTEN_REVISION, stage_passages, verify_snapshot)
from bootstrap import probe_python
from owned_process import (ensure_process_control, live_group_members, observe_processes,
                           start_owned, stop_owned)

ARMS = {
    'mlx-kokoro': ('mlx', 'mlx-community/Kokoro-82M-bf16', 'af_heart', MLX_REVISION),
    'mlx-qwen': ('mlx', 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16', 'Ryan', MLX_REVISION),
    'sglang-qwen': ('http-pcm', 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16', 'Ryan', SGLANG_REVISION),
    'kitten-pico': ('kitten-onnx', 'KittenML/kitten-tts-2-pico', 'Eleanor', KITTEN_REVISION),
}

# Each stage is an explicit invocation. Only the probe is the default: it does
# not quietly expand into the public-passage or sustained comparison.
STAGES = {
    'probe': {'wallSeconds': 90, 'loadSeconds': 45, 'requestSeconds': 30,
              'firstPcmSeconds': 10, 'audioSeconds': 8, 'maxNewTokens': 128,
              'repetitions': 1, 'sustainedSeconds': 0, 'maxRequests': 2},
    'short': {'wallSeconds': 180, 'loadSeconds': 60, 'requestSeconds': 45,
              'firstPcmSeconds': 10, 'audioSeconds': 20, 'maxNewTokens': 256,
              'repetitions': 1, 'sustainedSeconds': 0, 'maxRequests': 4},
    'sustained': {'wallSeconds': 240, 'loadSeconds': 60, 'requestSeconds': 45,
                  'firstPcmSeconds': 10, 'audioSeconds': 20, 'maxNewTokens': 256,
                  'repetitions': 1, 'sustainedSeconds': 30, 'maxRequests': 40},
    'legacy': {'wallSeconds': 600, 'loadSeconds': 600, 'requestSeconds': 120,
               'firstPcmSeconds': 0, 'audioSeconds': 30, 'maxNewTokens': 512,
               'repetitions': 2, 'sustainedSeconds': 30, 'maxRequests': 40},
}
PREVIOUS_STAGE = {'short': 'probe', 'sustained': 'short'}


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def comparison_source_hashes():
    return {name: sha256_file(HERE / name)
            for name in ('benchmark.py', 'benchmark_mac.py', 'owned_process.py', 'bootstrap.py',
                         'benchmarks/mlx-core-requirements.lock', 'benchmarks/mlx-build-requirements.lock',
                         '../web/tests/fixtures/speech-integrity.json')}


def identity_for_gate(report):
    selected = {key: report.get(key) for key in
                ('arm', 'modelSnapshot', 'modelRevision', 'precision', 'voice', 'runtimeRevision', 'speed')}
    selected['hardware'] = {key: report.get('hardware', {}).get(key)
                            for key in ('platform', 'machine', 'chip', 'memoryBytes', 'osVersion')}
    selected['generationSettings'] = report.get('generationSettings')
    selected['sourceHashes'] = report.get('sourceHashes')
    return selected


def validate_previous_stage(path, current):
    """A completed PCM probe unlocks more measurement, never speech acceptance."""
    expected = PREVIOUS_STAGE.get(current['stage'])
    if expected is None:
        if path is not None:
            raise PreflightError('STAGE_EVIDENCE_UNEXPECTED', '--previous-report is only used by short and sustained stages.')
        return None
    if path is None:
        raise PreflightError('STAGE_EVIDENCE_REQUIRED',
                             f'The {current["stage"]} stage requires --previous-report from a completed {expected} stage for this same arm.')
    try:
        raw = path.read_bytes()
        previous = json.loads(raw)
        if previous.get('stage') != expected or previous.get('completed') is not True or previous.get('cleanupVerified') is not True:
            raise ValueError('The prior stage did not complete with verified cleanup.')
        if previous.get('failed') or previous.get('stoppedForBudget') or previous.get('cleanupErrors') or previous.get('preflightReady') is not True:
            raise ValueError('The prior report contains a failure, budget stop, or failed preflight.')
        if identity_for_gate(previous) != identity_for_gate(current):
            raise ValueError('Model, voice, precision, runtime, settings, hardware or benchmark source differ from the prior stage.')
        evidence = previous.get('inferenceEvidence')
        if not isinstance(evidence, dict) or not evidence.get('files'):
            raise ValueError('The prior report has no retained inference/WAV evidence hashes.')
        root = path.parent.resolve()
        for relative, expected_hash in evidence['files'].items():
            target = (root / relative).resolve()
            if root not in target.parents or sha256_file(target) != expected_hash:
                raise ValueError('The prior retained report/WAV evidence is missing or changed: ' + relative)
        inference = json.loads((root / 'inference/report.json').read_text())
        if inference.get('failed') or inference.get('passedSignalChecks') is not True or inference.get('runPlan', {}).get('stage') != expected:
            raise ValueError('The prior inference report does not establish its completed signal checks.')
        retained = retain_inference_evidence(root, previous)
        if retained != evidence:
            raise ValueError('The prior report omits or changes its complete canonical stage evidence.')
        return {'expectedStage': expected, 'runnerReportSha256': hashlib.sha256(raw).hexdigest(),
                'inferenceReportSha256': evidence['files']['inference/report.json'],
                'snapshotFiles': previous.get('snapshot', {}).get('files'),
                'serverBinarySha256': previous.get('serverBinarySha256'),
                'childPython': {key: previous.get('childPython', {}).get(key) for key in ('version', 'architecture')},
                'runtimeEnvironment': evidence['runtimeEnvironment'],
                'measurementGateOnly': True, 'speechAcceptanceEstablished': False}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, RuntimeError) as exc:
        raise PreflightError('STAGE_EVIDENCE_INVALID', str(exc)) from exc


def retain_inference_evidence(output, report):
    """Require real retained PCM/report correspondence before unlocking a stage."""
    path = output / 'inference/report.json'
    inference = json.loads(path.read_text())
    if inference.get('failed') or inference.get('passedSignalChecks') is not True:
        raise RuntimeError('The benchmark process exited without a completed signal report.')
    if inference.get('runPlan', {}).get('stage') != report['stage']:
        raise RuntimeError('The inference report belongs to a different stage.')
    if inference.get('benchmarkSha256') != report['sourceHashes']['benchmark.py']:
        raise RuntimeError('Benchmark source changed during the measurement.')
    expected_runtime = ARMS[report['arm']][0]
    expected_model = 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice' if expected_runtime == 'http-pcm' else report['modelSnapshot']
    if inference.get('runtime') != expected_runtime or inference.get('model') != expected_model or inference.get('speed') != 1:
        raise RuntimeError('The inference report changed the selected runtime, model or speed.')
    for key in ('runtimeRevision', 'modelRevision', 'precision', 'voice'):
        if inference.get(key) != report[key]:
            raise RuntimeError('The inference report changed the selected ' + key + '.')
    rows = inference.get('requests')
    minimum = 2 if report['stage'] == 'probe' else 4 if report['stage'] == 'short' else 5 if report['stage'] == 'sustained' else 1
    if not isinstance(rows, list) or len(rows) < minimum:
        raise RuntimeError('The inference report is missing required stage requests.')
    if report['stage'] in ('probe', 'short') and len(rows) != minimum:
        raise RuntimeError('The inference report contains extra stage requests.')
    if report['stage'] != 'legacy':
        passages = stage_passages(report['stage'], DEFAULT_PASSAGES, [])
        if inference.get('sourcePassages') != passages or inference.get('passagesSha256') != hashlib.sha256(json.dumps(passages, sort_keys=True, ensure_ascii=False).encode()).hexdigest():
            raise RuntimeError('The inference report changed the canonical staged sources.')
        first_phase = 'first-observed-request' if expected_runtime == 'http-pcm' else 'first-request-after-load'
        schedule = [(first_phase, passages[0], 1), *[('warm', passage, 1) for passage in passages]]
        for index, row in enumerate(rows):
            if index < len(schedule):
                phase, passage, repetition = schedule[index]
            else:
                phase, repetition = 'sustained', index - len(schedule) + 1
                passage = passages[(repetition - 1) % len(passages)]
            if (row.get('phase'), row.get('id'), row.get('sourceText'), row.get('repetition')) != (phase, passage['id'], passage['text'], repetition):
                raise RuntimeError('The inference report changed the staged source order, text or repetition.')
    files = {'inference/report.json': sha256_file(path)}
    for row in rows:
        if row.get('acceptedForThroughput') is not True or row.get('pcm', {}).get('firstSignalSourceOffsetSeconds') is None:
            raise RuntimeError('A retained request failed signal/transport checks.')
        source = row.get('sourceText')
        if not isinstance(source, str) or row.get('sourceSha256') != hashlib.sha256(source.encode()).hexdigest():
            raise RuntimeError('The retained source text and hash disagree.')
        stem = f'{row["phase"]}-{row["id"]}-{row["repetition"]}'
        if not re.fullmatch(r'[A-Za-z0-9_-]+', stem):
            raise RuntimeError('Invalid retained request filename.')
        for suffix in ('.wav', '.json'):
            relative = 'inference/' + stem + suffix
            actual = sha256_file(output / relative)
            if suffix == '.wav' and actual != row['pcm'].get('sha256'):
                raise RuntimeError('The retained WAV hash differs from its measured PCM.')
            files[relative] = actual
    environment = {key: inference.get(key) for key in ('python', 'machine', 'runtimeEnvironmentVersions', 'lockedPythonEnvironment')}
    if not isinstance(environment['python'], str) or not environment['python'] or environment['machine'] != 'arm64':
        raise RuntimeError('The inference report lacks its actual native Python version/architecture.')
    if not isinstance(environment['runtimeEnvironmentVersions'], dict):
        raise RuntimeError('The inference report lacks its runtime dependency versions.')
    previous = report.get('previousStage')
    if previous and environment != previous['runtimeEnvironment']:
        raise PreflightError('STAGE_ENVIRONMENT_CHANGED', 'The actual Python or runtime dependencies changed since the preceding stage; begin a new probe.')
    return {'files': files, 'completedRequests': len(rows), 'runtimeEnvironment': environment,
            'measurementGateOnly': True, 'speechAcceptanceEstablished': False,
            'limits': 'Nonquiet PCM, transport completion and optional forced timings do not independently prove complete source speech.'}


class EventWatchdog:
    """Observe flushed child milestones; never interrupt an unowned PID."""
    def __init__(self, path, launched, plan, clock=time.monotonic):
        self.path, self.launched, self.plan = path, launched, plan
        self.clock = clock
        self.offset, self.partial = 0, b''
        self.load_ready = False
        self.request_started = None
        self.first_pcm = False
        self.requests_finished = 0
        self.phase = 'runtime-load'
        self.last_event_time = launched

    def observe(self, now=None):
        try:
            with self.path.open('rb') as stream:
                stream.seek(self.offset)
                data = stream.read(1024 * 1024 + 1)
                self.offset = stream.tell()
        except FileNotFoundError:
            data = b''
        # Read first: a concurrently flushed milestone may legitimately be
        # newer than a timestamp captured by the caller before opening the file.
        # Explicit `now` is reserved for deterministic clock fixtures.
        if now is None:
            now = self.clock()
        if len(data) + len(self.partial) > 1024 * 1024:
            raise RuntimeError('Benchmark event stream exceeded its bounded unread size.')
        lines = (self.partial + data).split(b'\n')
        self.partial = lines.pop()
        for line in lines:
            if not line:
                continue
            event = json.loads(line)
            name = event.get('event')
            if name not in ('runtime-load-start', 'runtime-load-ready', 'request-start', 'pcm-first',
                            'request-audio-complete', 'alignment-start', 'alignment-finish', 'request-finish'):
                continue
            at = event.get('monotonicSeconds')
            if type(at) not in (int, float) or not math.isfinite(at) or not self.launched <= at <= now + .01 or at < self.last_event_time:
                raise RuntimeError('Invalid or nonmonotonic benchmark event clock.')
            self.last_event_time = at
            if name == 'runtime-load-ready':
                if self.load_ready:
                    raise RuntimeError('Repeated runtime-ready event.')
                if at - self.launched >= self.plan['loadSeconds']:
                    return 'runtime-load-time-budget'
                self.load_ready = True
                self.phase = 'between-requests'
            elif name == 'request-start':
                if not self.load_ready or self.request_started is not None:
                    raise RuntimeError('Invalid overlapping request or request before runtime-ready event.')
                self.request_started, self.first_pcm, self.phase = at, False, 'first-pcm'
            elif name == 'pcm-first':
                if self.request_started is None or self.first_pcm:
                    raise RuntimeError('PCM event has no matching request or repeats its first sample.')
                if self.plan['firstPcmSeconds'] and at - self.request_started >= self.plan['firstPcmSeconds']:
                    return 'first-pcm-time-budget'
                self.first_pcm, self.phase = True, 'generation'
            elif name == 'alignment-start':
                self.phase = 'alignment'
            elif name == 'request-finish':
                if self.request_started is None or not self.first_pcm:
                    raise RuntimeError('Request-finish event has no matching request or materialized PCM.')
                if at - self.request_started >= self.plan['requestSeconds']:
                    return 'alignment-request-time-budget' if self.phase == 'alignment' else 'generation-request-time-budget'
                self.request_started, self.phase = None, 'between-requests'
                self.requests_finished += 1
        if not self.load_ready and now - self.launched >= self.plan['loadSeconds']:
            return 'runtime-load-time-budget'
        if self.request_started is not None:
            elapsed = now - self.request_started
            if not self.first_pcm and self.plan['firstPcmSeconds'] and elapsed >= self.plan['firstPcmSeconds']:
                return 'first-pcm-time-budget'
            if elapsed >= self.plan['requestSeconds']:
                return 'alignment-request-time-budget' if self.phase == 'alignment' else 'generation-request-time-budget'
        return None


class PreflightError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(code + ': ' + message)
        self.code = code


def query(args, *, timeout=3):
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT, timeout=timeout,
                                       env={**os.environ, 'LC_ALL': 'C'}).strip()
    except (OSError, subprocess.SubprocessError) as exc:
        return {'unavailable': str(exc)}


def swap_used_bytes(text):
    match = re.search(r'\bused\s*=\s*(\d+(?:\.\d+)?)([KMGT])\b', text) if isinstance(text, str) else None
    if not match:
        return None
    return int(Decimal(match[1]) * 1024 ** ('KMGT'.index(match[2]) + 1))


def mac_state(*, vm_stat=False):
    if sys.platform != 'darwin':
        return {'available': False, 'reason': 'macOS system pressure is unavailable on this host.'}
    swap = query(['sysctl', '-n', 'vm.swapusage'])
    level = query(['sysctl', '-n', 'kern.memorystatus_vm_pressure_level'])
    used = swap_used_bytes(swap)
    result = {'available': level in ('1', '2', '4') and used is not None, 'swapUsage': swap, 'swapUsedBytes': used,
              'pressureLevelRaw': level}
    if vm_stat:
        result['vmStat'] = query(['vm_stat'])
    return result


def positive_bytes(value):
    if not isinstance(value, str) or not re.fullmatch(r'[1-9]\d*', value):
        return None
    return int(value)


def profiler_memory_bytes(value):
    # macOS's physical_memory field labels installed binary capacity as GB.
    # A fallback is corroborated below against an exact byte count, not rounded.
    match = re.fullmatch(r'(\d+(?:\.\d+)?)\s+(MB|GB|TB|MiB|GiB|TiB)', value) if isinstance(value, str) else None
    if not match:
        return None
    try:
        size = Decimal(match[1]) * 1024 ** {'MB': 2, 'MiB': 2, 'GB': 3, 'GiB': 3, 'TB': 4, 'TiB': 4}[match[2]]
        return int(size) if size > 0 and size == size.to_integral_value() else None
    except (InvalidOperation, ValueError):
        return None


def pressure_total_bytes(value):
    # -Q is a read-only query. Its installed-memory line is identity evidence;
    # a free percentage is not the warning/critical measurement used by budgets.
    matches = re.findall(r'^The system has ([1-9]\d*)(?: bytes)? \(([1-9]\d*) pages with a page size of ([1-9]\d*)\)\.$',
                         value, re.MULTILINE) if isinstance(value, str) else []
    if len(matches) != 1:
        return None
    total, pages, page_size = map(int, matches[0])
    return total if pages * page_size == total else None


def hardware():
    info = {'platform': sys.platform, 'machine': platform.machine(), 'chip': None, 'memoryBytes': None,
            'osVersion': platform.mac_ver()[0] or None, 'identitySources': {}, 'identityErrors': []}
    if sys.platform != 'darwin':
        return info
    chip = query(['/usr/sbin/sysctl', '-n', 'machdep.cpu.brand_string'])
    memory = query(['/usr/sbin/sysctl', '-n', 'hw.memsize'])
    info['chip'] = chip if isinstance(chip, str) and chip.strip() and '\n' not in chip else None
    info['memoryBytes'] = positive_bytes(memory)
    info['identitySources']['sysctl'] = {'chip': info['chip'], 'memoryBytes': info['memoryBytes'],
                                        'chipUnavailable': chip if isinstance(chip, dict) else None,
                                        'memoryUnavailable': memory if isinstance(memory, dict) else None}
    if info['chip'] is not None and info['memoryBytes'] is not None:
        return info
    # Never retain the full hardware JSON: it may contain serial/UUID/UDID fields.
    raw = query(['/usr/sbin/system_profiler', 'SPHardwareDataType', '-json', '-detailLevel', 'mini', '-timeout', '5'], timeout=8)
    filtered = {'chip': None, 'memoryBytes': None}
    if isinstance(raw, str):
        try:
            rows = json.loads(raw).get('SPHardwareDataType')
            if not isinstance(rows, list) or len(rows) != 1 or not isinstance(rows[0], dict):
                raise ValueError('expected one hardware record')
            raw_chip = rows[0].get('chip_type')
            filtered['chip'] = raw_chip if isinstance(raw_chip, str) and raw_chip.strip() and '\n' not in raw_chip else None
            filtered['memoryBytes'] = profiler_memory_bytes(rows[0].get('physical_memory'))
        except (AttributeError, TypeError, ValueError):
            filtered['unavailable'] = 'Hardware JSON did not contain one valid SPHardwareDataType record.'
    else:
        filtered['unavailable'] = raw.get('unavailable', 'Hardware query unavailable.')
    info['identitySources']['systemProfiler'] = filtered
    raw_total = query(['/usr/bin/memory_pressure', '-Q'])
    total = pressure_total_bytes(raw_total)
    info['identitySources']['memoryPressureQuery'] = {'memoryBytes': total,
                                                     'unavailable': raw_total if isinstance(raw_total, dict) else None}
    for field, fallback in (('chip', filtered['chip']), ('memoryBytes', filtered['memoryBytes'])):
        current = info[field]
        if current is not None and fallback is not None and current != fallback:
            info['identityErrors'].append('Hardware identity sources disagree on ' + field + '.')
    known_memory = info['memoryBytes'] or filtered['memoryBytes']
    if total is not None and known_memory is not None and total != known_memory:
        info['identityErrors'].append('memory_pressure total bytes disagree with the reported installed memory.')
    if info['chip'] is None:
        info['chip'] = filtered['chip']
    if info['memoryBytes'] is None and total is not None and total == filtered['memoryBytes']:
        info['memoryBytes'] = total
    return info


def require_target(info, allow_other=False):
    if info['platform'] != 'darwin' or info['machine'].lower() != 'arm64':
        raise RuntimeError('This comparison requires an actual arm64 Mac. No Linux/remote/other-engine substitute is permitted.')
    if info.get('identityErrors'):
        raise PreflightError('HARDWARE_IDENTITY_CONFLICT', ' '.join(info['identityErrors']) + ' No inference process was started.')
    if not info.get('chip') or not info.get('memoryBytes'):
        raise PreflightError('HARDWARE_IDENTITY_UNAVAILABLE', 'Chip/installed memory could not be established. No inference process was started.')
    if not allow_other and (info['chip'] != 'Apple M1 Pro' or str(info['memoryBytes']) != str(16 * 1024 ** 3)):
        raise RuntimeError('Expected the target Apple M1 Pro with 16 GiB; --allow-other-apple-silicon explicitly labels a different device.')


def measurement_preflight(initial):
    """Identity does not establish permission to measure or clean up inference."""
    result = {'ready': False, 'issues': [], 'runnerRssBytes': None, 'processControlReady': False}
    if initial.get('pressureLevelRaw') not in ('1', '2', '4'):
        result['issues'].append({'code': 'SYSTEM_PRESSURE_UNAVAILABLE', 'message': 'The memory-pressure level sysctl is unavailable or invalid; memory_pressure -Q free percentage is not a replacement.'})
    elif initial['pressureLevelRaw'] != '1':
        result['issues'].append({'code': 'SYSTEM_PRESSURE_NOT_NORMAL', 'message': 'Memory pressure is already warning or critical.'})
    if type(initial.get('swapUsedBytes')) is not int or initial['swapUsedBytes'] < 0:
        result['issues'].append({'code': 'SYSTEM_SWAP_UNAVAILABLE', 'message': 'Used system swap could not be measured; missing data is not zero swap.'})
    try:
        ensure_process_control()
        result['processControlReady'] = True
        rows = observe_processes()
        selected = [row for row in rows if row.pid == os.getpid() and not row.state.startswith('Z')]
        if len(selected) != 1 or type(selected[0].rss_kib) is not int or selected[0].rss_kib <= 0:
            raise RuntimeError('A positive RSS observation for this runner is unavailable.')
        result['runnerRssBytes'] = selected[0].rss_kib * 1024
    except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
        result['issues'].append({'code': getattr(exc, 'code', 'PROCESS_OBSERVATION_UNAVAILABLE'), 'message': str(exc)})
    result['ready'] = not result['issues']
    return result


def budget_reason(elapsed, peak_rss, initial, current, wall_seconds, rss_mib, swap_mib):
    if elapsed >= wall_seconds:
        return 'wall-time-budget'
    if peak_rss is not None and peak_rss > rss_mib * 1024 ** 2:
        return 'sampled-process-tree-rss-budget'
    before, after = initial.get('swapUsedBytes'), current.get('swapUsedBytes')
    if before is not None and after is not None and after - before > swap_mib * 1024 ** 2:
        return 'system-swap-growth-budget'
    # XNU's sysctl converts internal pressure to event_private.h dispatch flags:
    # normal=1, warning=2, critical=4 (xnu-12377.1.9). Keep raw observations;
    # unrelated applications can cause pressure, so this is not causal attribution.
    if current.get('pressureLevelRaw') in ('2', '4'):
        return 'system-memory-pressure-warning-or-critical'
    return None


def native_child_python(executable):
    # Reuse the launcher's actual-execution probe and native arch prefix. A
    # native controller must not accidentally launch an Intel-only Kitten env.
    selected = probe_python(executable)
    if not selected.valid or selected.architecture != 'arm64' or selected.command[:2] != ('/usr/bin/arch', '-arm64'):
        raise RuntimeError('The selected benchmark Python is not a supported native arm64 interpreter: ' +
                           selected.error + ' No interpreter was substituted; set --runtime-python explicitly.')
    return list(selected.command), asdict(selected)


def require_free_port(port):
    with socket.socket() as probe:
        probe.settimeout(.2)
        if probe.connect_ex(('127.0.0.1', port)) == 0:
            raise RuntimeError('The selected loopback port is already serving. Choose a free port; no existing server will be stopped or measured.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arm', choices=tuple(ARMS), required=True)
    parser.add_argument('--stage', choices=tuple(STAGES), default='probe',
                        help='Probe only by default. Short and sustained each require their own explicit invocation and prior successful same-arm evidence.')
    parser.add_argument('--previous-report', type=Path,
                        help='runner-report.json from the immediately preceding same-arm stage; this unlocks measurement, not speech acceptance.')
    parser.add_argument('--model-path', type=Path)
    parser.add_argument('--preflight-only', action='store_true',
                        help='Check hardware, required measurements and harmless process cleanup only; do not read model files or launch inference.')
    parser.add_argument('--runtime-python', type=Path, default=Path(sys.executable))
    parser.add_argument('--server-bin', type=Path)
    parser.add_argument('--runtime-source', type=Path, help='Clean pinned SGLang checkout used to build --server-bin.')
    parser.add_argument('--port', type=int, default=18080)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--allow-other-apple-silicon', action='store_true')
    parser.add_argument('--rss-limit-mib', type=int, default=8192, help='Chosen sampled process-tree budget, not a hard OS memory limit or guaranteed-safe footprint.')
    parser.add_argument('--swap-growth-limit-mib', type=int, default=256)
    parser.add_argument('--wall-seconds', type=float)
    parser.add_argument('--load-timeout', type=float)
    parser.add_argument('--request-timeout', type=float)
    parser.add_argument('--first-pcm-timeout', type=float)
    parser.add_argument('--max-audio-seconds', type=float)
    parser.add_argument('--max-new-tokens', type=int)
    parser.add_argument('--repetitions', type=int)
    parser.add_argument('--sustained-seconds', type=float)
    parser.add_argument('--streaming-interval', type=float, default=2)
    parser.add_argument('--initial-codec-chunk-frames', type=int, default=5)
    parser.add_argument('--seed', type=int, default=0)
    parser.add_argument('--align-endpoint')
    args = parser.parse_args()
    plan = dict(STAGES[args.stage])
    for option, key in (('wall_seconds', 'wallSeconds'), ('load_timeout', 'loadSeconds'),
                        ('request_timeout', 'requestSeconds'), ('first_pcm_timeout', 'firstPcmSeconds'),
                        ('max_audio_seconds', 'audioSeconds'), ('max_new_tokens', 'maxNewTokens'),
                        ('repetitions', 'repetitions'), ('sustained_seconds', 'sustainedSeconds')):
        if getattr(args, option) is not None:
            plan[key] = getattr(args, option)
        setattr(args, option, plan[key])
    if not args.preflight_only and args.model_path is None:
        parser.error('--model-path is required unless --preflight-only is selected.')
    if not 1 <= args.rss_limit_mib <= 65536 or not 0 <= args.swap_growth_limit_mib <= 16384 or not math.isfinite(args.wall_seconds) or not 1 <= args.wall_seconds <= 7200:
        parser.error('Use bounded budgets: RSS 1–65536 MiB, swap growth 0–16384 MiB, wall 1–7200s.')
    if not 1 <= args.port <= 65535 or not 1 <= args.repetitions <= 20 or not math.isfinite(args.sustained_seconds) or not 0 <= args.sustained_seconds <= 3600:
        parser.error('Invalid port, repetition count, or sustained duration.')
    if any(not math.isfinite(value) or not 0 < value <= 600 for value in
           (args.load_timeout, args.request_timeout, args.max_audio_seconds)) or not math.isfinite(args.first_pcm_timeout) or not 0 <= args.first_pcm_timeout <= 600:
        parser.error('Load/request/audio bounds must be positive and at most 600s; first PCM is 0–600s (zero disables only legacy).')
    if not 1 <= args.max_new_tokens <= 4096 or args.stage != 'legacy' and args.first_pcm_timeout == 0:
        parser.error('Use 1–4096 generation tokens and a positive first-PCM timeout for staged runs.')
    if args.first_pcm_timeout > args.request_timeout:
        parser.error('The first-PCM timeout cannot exceed the total request timeout.')
    if args.stage != 'legacy' and (args.repetitions != 1 or args.stage != 'sustained' and args.sustained_seconds != 0):
        parser.error('Staged runs use exactly one warm repetition and no sustained sweep before the sustained stage; choose --stage legacy for the original sweep controls.')
    if args.stage == 'sustained' and not 1 <= args.sustained_seconds <= 120:
        parser.error('The sustained stage requires 1–120 seconds; use legacy for a different explicit experiment.')
    if not .08 <= args.streaming_interval <= 4 or not 0 <= args.initial_codec_chunk_frames <= 25 or not 0 <= args.seed < 2 ** 32:
        parser.error('Invalid streaming interval, initial chunk frames, or seed.')
    args.output.mkdir(parents=True, exist_ok=False)
    runtime, snapshot_model, voice, revision = ARMS[args.arm]
    model_revision, precision = MODEL_PINS[snapshot_model]
    report = {'schema': 2, 'arm': args.arm, 'stage': args.stage, 'stagePlan': plan, 'hardware': hardware(), 'modelSnapshot': snapshot_model,
              'modelRevision': model_revision, 'precision': precision, 'voice': voice, 'runtimeRevision': revision,
              'sourceHashes': comparison_source_hashes(),
              'generationSettings': {'seed': args.seed, 'streamingIntervalSeconds': args.streaming_interval,
                                     'initialCodecChunkFrames': args.initial_codec_chunk_frames,
                                     'alignmentRequested': bool(args.align_endpoint),
                                     'alignmentEndpointSha256': hashlib.sha256(args.align_endpoint.encode()).hexdigest() if args.align_endpoint else None},
              'speed': 1, 'actualPlaybackUnderflows': None, 'actualFirstAlignedAudiblePlaybackSeconds': None,
              'actualFirstAudiblePlaybackSeconds': None, 'systemObservations': [],
              'preflight': {'identityReady': False, 'measurement': None},
              'preflightOnly': args.preflight_only, 'preflightReady': False,
              'inferenceStartAttempted': False, 'completed': False, 'cleanupVerified': False,
              'speechAcceptanceEstablished': False,
              'budgets': {'rssMiB': args.rss_limit_mib, 'systemSwapGrowthMiB': args.swap_growth_limit_mib, 'wallSeconds': args.wall_seconds},
              'limits': ['RSS is sampled, not a hard OS allocation cap; short peaks may be missed.',
                         'The watchdog stops only its own benchmark/server processes and never changes models.',
                         'System pressure/swap are system-wide observations, not attributed solely to the model.',
                         'MLX Kokoro bf16 is a different precision from browser Kokoro Q8.',
                         'A completed inference benchmark is not a Chrome or audible-playback result.',
                         'Prior-stage gates authorize only more measurement; signal checks do not prove complete source speech.',
                         'Each stage launches a new process; warm requests are warmed only within that stage, not reused audio.']}
    owned, logs, server, child, deadline = [], [], None, None, None
    started = time.monotonic()
    memory = MemorySampler(os.getpid())
    try:
        require_target(report['hardware'], args.allow_other_apple_silicon)
        report['preflight']['identityReady'] = True
        report['initialSystemState'] = mac_state(vm_stat=True)
        initial = report['initialSystemState']
        measured = measurement_preflight(initial)
        report['preflight']['measurement'] = measured
        if not measured['ready']:
            issues = '; '.join(issue['code'] + ': ' + issue['message'] for issue in measured['issues'])
            raise PreflightError('MEASUREMENT_PREFLIGHT_FAILED', issues +
                                 ' No native inference process was started. Run the local companion and this benchmark in a normal supported local session where process, pressure and swap observation are available; rerun --preflight-only before inference.')
        reason = budget_reason(0, measured['runnerRssBytes'], initial, initial,
                               args.wall_seconds, args.rss_limit_mib, args.swap_growth_limit_mib)
        if reason:
            raise RuntimeError('Benchmark preflight budget exceeded: ' + reason + '. No native inference process was started.')
        report['preflightReady'] = True
        if args.preflight_only:
            report['limits'].append('Preflight-only does not validate model files, runtime dependencies or speech. No inference process was started.')
            return 0
        report['previousStage'] = validate_previous_stage(args.previous_report, report)
        report['snapshot'] = verify_snapshot(args.model_path, model_revision)
        if report['previousStage'] and report['previousStage']['snapshotFiles'] != report['snapshot']['files']:
            raise PreflightError('STAGE_SNAPSHOT_CHANGED', 'The selected snapshot files differ from the preceding stage; begin a new probe.')
        report['snapshotVerificationReadsModelFilesBeforeLoad'] = True
        python_command, report['childPython'] = native_child_python(args.runtime_python)
        if report['previousStage'] and report['previousStage']['childPython'] != {key: report['childPython'].get(key) for key in ('version', 'architecture')}:
            raise PreflightError('STAGE_PYTHON_CHANGED', 'The native Python version or architecture differs from the preceding stage; begin a new probe.')
        report['childPythonCommand'] = python_command
        command = [*python_command, '-E', '-s', '-B', str(HERE / 'benchmark.py'), '--runtime', runtime,
                   '--stage', args.stage,
                   '--model', snapshot_model, '--model-path', str(args.model_path.resolve()), '--revision', model_revision,
                   '--precision', precision, '--voice', voice, '--runtime-revision', revision,
                   '--repetitions', str(args.repetitions), '--sustained-seconds', str(args.sustained_seconds),
                   '--max-requests', str(plan['maxRequests']), '--max-wall-seconds', str(args.wall_seconds), '--max-audio-seconds', str(args.max_audio_seconds),
                   '--request-timeout', str(args.request_timeout), '--first-pcm-timeout', str(args.first_pcm_timeout),
                   '--max-new-tokens', str(args.max_new_tokens), '--seed', str(args.seed),
                   '--streaming-interval', str(args.streaming_interval), '--initial-codec-chunk-frames', str(args.initial_codec_chunk_frames),
                   '--output', str(args.output / 'inference')]
        if args.align_endpoint:
            command += ['--align-endpoint', args.align_endpoint]
            report['limits'].append('External aligner memory is outside this owned-process RSS budget; measure its PID separately before claiming combined resource use.')
        with memory:
            def monitor(phase):
                current = mac_state()
                report['systemObservations'].append({'elapsedSeconds': time.monotonic() - started, 'phase': phase, 'system': current})
                reason = budget_reason(time.monotonic() - started, memory.peak_bytes, initial, current,
                                       args.wall_seconds, args.rss_limit_mib, args.swap_growth_limit_mib)
                if current.get('pressureLevelRaw') not in ('1', '2', '4') or current.get('swapUsedBytes') is None:
                    reason = reason or 'system-pressure-monitor-unavailable'
                if memory.last_sample_at is not None and time.monotonic() - memory.last_sample_at > 4:
                    reason = reason or 'process-rss-monitor-stale'
                if reason:
                    report['stoppedForBudget'] = reason
                    raise RuntimeError('Benchmark stopped: ' + reason + '. The selected model and precision were not changed.')
            monitor('before-inference')
            sampling_started = time.monotonic()
            while memory.last_sample_at is None and time.monotonic() - sampling_started < 4:
                time.sleep(.05)
            if memory.last_sample_at is None:
                raise RuntimeError('Process RSS sampling is unavailable. No native inference process was started.')
            if runtime == 'http-pcm':
                if not args.server_bin or not args.runtime_source:
                    raise RuntimeError('SGLang requires --server-bin and its clean pinned --runtime-source; no runtime is installed automatically.')
                source_head = subprocess.check_output(['git', '-C', str(args.runtime_source), 'rev-parse', 'HEAD'], text=True).strip()
                dirty = subprocess.check_output(['git', '-C', str(args.runtime_source), 'status', '--porcelain', '--untracked-files=no'], text=True).strip()
                if source_head != SGLANG_REVISION or dirty:
                    raise RuntimeError('The native server source is not the clean reviewed SGLang revision.')
                report['serverBinarySha256'] = sha256_file(args.server_bin)
                if report['previousStage'] and report['serverBinarySha256'] != report['previousStage']['serverBinarySha256']:
                    raise PreflightError('STAGE_RUNTIME_CHANGED', 'The native server executable changed after the prior stage; begin a new probe.')
                report['serverSourceRevision'] = source_head
                report['serverBuildAttestation'] = 'Source revision and executable hash recorded; retain the build log to associate the binary with this source.'
                report['nativeBuildMlxCppPin'] = 'fc344c986c4169d99f76b5d95ae6b4a58a359a63'
                endpoint = f'http://127.0.0.1:{args.port}'
                require_free_port(args.port)
                model_name = 'Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice'
                server_command = [str(args.server_bin.resolve()), '--model-path', str(args.model_path.resolve()), '--model-name', model_name,
                                  '--host', '127.0.0.1', '--port', str(args.port), '--max-queued-requests', '1', '--request-timeout-s', str(math.ceil(args.request_timeout))]
                report['serverCommand'] = server_command
                log = (args.output / 'server.log').open('w'); logs.append(log)
                launched = time.monotonic()
                report['inferenceStartAttempted'] = True
                server = start_owned(server_command, stdout=log, stderr=subprocess.STDOUT); owned.append(server)
                while True:
                    monitor('server-startup')
                    if time.monotonic() - launched >= args.load_timeout:
                        report['stoppedForBudget'] = 'server-load-time-budget'
                        raise RuntimeError('Native server startup exceeded the explicit load budget; no speech request was started.')
                    if server.poll() is not None:
                        raise RuntimeError('The selected native server exited during startup; inspect server.log.')
                    try:
                        with urllib.request.urlopen(endpoint + '/health', timeout=1) as response:
                            if response.status == 200:
                                break
                    except (OSError, ValueError):
                        pass
                    time.sleep(.2)
                report['processColdServerLaunchToHealthySeconds'] = time.monotonic() - launched
                report['serverReadinessIncludesWarmup'] = None
                if server.poll() is not None:
                    raise RuntimeError('The owned server exited immediately after health became available; no other server will be measured.')
                command[command.index('--model') + 1] = model_name
                command += ['--endpoint', endpoint, '--server-pid', str(server.pid)]
            report['benchmarkCommand'] = command
            log = (args.output / 'benchmark.log').open('w'); logs.append(log)
            report['inferenceStartAttempted'] = True
            child_launched = time.monotonic()
            child = start_owned(command, stdout=log, stderr=subprocess.STDOUT); owned.append(child)
            deadline = EventWatchdog(args.output / 'inference/events.jsonl', child_launched, plan)
            while child.poll() is None:
                monitor('inference')
                reason = deadline.observe()
                if reason:
                    report['stoppedForBudget'] = reason
                    report['watchdogPhase'] = deadline.phase
                    raise RuntimeError('Benchmark stopped: ' + reason + '. Only this runner\'s owned processes are cleaned up.')
                time.sleep(.2)
            report['benchmarkExitCode'] = child.returncode
            reason = deadline.observe()
            if reason:
                report['stoppedForBudget'] = reason
                report['watchdogPhase'] = deadline.phase
                raise RuntimeError('Completed inference exceeded its explicit deadline: ' + reason + '.')
            if child.returncode == 0:
                if not deadline.load_ready or deadline.request_started is not None or deadline.partial or not deadline.requests_finished:
                    raise RuntimeError('The child exited without complete load/request milestones; exit zero is not a completed stage.')
                report['inferenceEvidence'] = retain_inference_evidence(args.output, report)
                if report['inferenceEvidence']['completedRequests'] != deadline.requests_finished:
                    raise RuntimeError('Completed request reports and observed request-finish milestones differ.')
                report['completed'] = True
            else:
                report['failed'] = {'type': 'ChildExit', 'code': 'BENCHMARK_CHILD_FAILED',
                                    'message': 'The owned inference process exited unsuccessfully; inspect inference/report.json and benchmark.log.',
                                    'childExitCode': child.returncode}
    except Exception as exc:
        report['failed'] = {'type': type(exc).__name__, 'message': str(exc)}
        if getattr(exc, 'code', None):
            report['failed']['code'] = exc.code
    finally:
        for process in reversed(owned):
            try:
                stop_owned(process)
            except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
                report.setdefault('cleanupErrors', []).append({'type': type(exc).__name__, 'code': getattr(exc, 'code', None), 'message': str(exc)})
        if report.get('cleanupErrors'):
            report['completed'] = False
        report['cleanupVerified'] = bool(owned) and not report.get('cleanupErrors')
        if report['sourceHashes'] != comparison_source_hashes():
            report['completed'] = False
            report['failed'] = {'type': 'RuntimeError', 'message': 'Benchmark source changed during execution; this run cannot unlock another stage.'}
        for log in logs:
            log.close()
        if deadline is not None:
            report['watchdogProgress'] = {'phase': deadline.phase, 'requestsFinished': deadline.requests_finished,
                                          'requestPending': deadline.request_started is not None,
                                          'currentRequestFirstPcmObserved': deadline.first_pcm if deadline.request_started is not None else None}
        inference_path = args.output / 'inference/report.json'
        if inference_path.is_file():
            try:
                inference = json.loads(inference_path.read_text())
                if not isinstance(inference, dict):
                    raise ValueError('Inference report is not an object.')
                report['inferenceStatus'] = {'failed': inference.get('failed'), 'pendingRequest': inference.get('pendingRequest'),
                                             'requestsCompleted': len(inference.get('requests', [])),
                                             'passedSignalChecks': inference.get('passedSignalChecks') is True,
                                             'retainedWavCount': len(list((args.output / 'inference').glob('*.wav')))}
                failure = inference.get('failed')
                if report.get('failed', {}).get('type') == 'ChildExit' and isinstance(failure, dict):
                    report['failed'] = {**failure, 'code': failure.get('code', 'BENCHMARK_CHILD_FAILED'),
                                        'childExitCode': report['benchmarkExitCode']}
            except (OSError, ValueError, TypeError) as exc:
                report['inferenceStatusUnavailable'] = str(exc)
        report['watchdogProcessTreePeakRssBytes'] = memory.peak_bytes
        report['watchdogRssSamples'] = memory.samples
        report['watchdogRssErrors'] = memory.errors
        report['watchdogRssScope'] = 'Runner plus only its descendant benchmark/server processes; shared RSS is not unique physical footprint.'
        report['finalSystemState'] = mac_state(vm_stat=True)
        report['wallSeconds'] = time.monotonic() - started
        (args.output / 'runner-report.json').write_text(json.dumps(report, indent=2) + '\n')
        print(json.dumps({'completed': report.get('completed', False), 'preflightOnly': args.preflight_only,
                          'identityReady': report['preflight']['identityReady'],
                          'measurementReady': bool((report['preflight']['measurement'] or {}).get('ready')),
                          'preflightReady': report['preflightReady'], 'inferenceStartAttempted': report['inferenceStartAttempted'],
                          'failed': report.get('failed'), 'output': str(args.output)}, indent=2))
    return 0 if report.get('completed') else 1


if __name__ == '__main__':
    raise SystemExit(main())
