"""Independent, unprompted English ASR gate for timing recovery or passage audio.

This is a conservative transcript agreement check, not a pronunciation proof.
Weights are installed explicitly by the manager. Inference never downloads them,
changes the TTS selection, edits the PCM, or retains another resident model.
"""
from __future__ import annotations

import gc
import hashlib
import json
import math
import os
from pathlib import Path
import re
import time
import unicodedata

from model_catalog import VERIFIER_REPOSITORY, VERIFIER_REVISION, VERIFIER_WEIGHTS_SHA256

MAX_AUDIO_SECONDS = 30
MAX_SOURCE_CHARACTERS = 8000
MAX_VERIFICATION_SECONDS = 60
_ASSET_CHECK = None


class SpeechAdherenceError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def lexical_words(text: str) -> list[str]:
    """Only case, canonical Unicode and punctuation differ; no word substitutions."""
    text = unicodedata.normalize('NFC', text).translate(str.maketrans({'’': "'", '‘': "'"})).casefold()
    return re.findall(r"[^\W_]+(?:'[^\W_]+)*", text, re.UNICODE)


def transcript_agrees(source: str, recognized: str) -> bool:
    expected = lexical_words(source)
    return bool(expected) and expected == lexical_words(recognized)


def _digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def verifier_assets() -> Path:
    """Require the manager's pinned local snapshot, never a mutable Hub lookup."""
    global _ASSET_CHECK
    configured = os.getenv('CADENCE_VERIFIER_MODEL_PATH')
    if not configured:
        raise SpeechAdherenceError('VERIFIER_UNAVAILABLE', 'The speech verifier is not installed. Retry Qwen Install; the recovered audio was not made playable.')
    root = Path(configured).expanduser().absolute()
    try:
        if root.is_symlink() or not root.is_dir():
            raise ValueError('Invalid verifier asset directory.')
        manifest_path = root / 'cadence-assets.json'
        manifest = json.loads(manifest_path.read_text())
        if manifest.get('repository') != VERIFIER_REPOSITORY or manifest.get('revision') != VERIFIER_REVISION:
            raise ValueError('The installed speech verifier has a different revision.')
        records = manifest.get('files', [])
        required = {'model.safetensors', 'config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer_config.json', 'vocab.json', 'merges.txt'}
        names = [item['file'] for item in records]
        if not required.issubset(names) or len(names) != len(set(names)):
            raise ValueError('The speech verifier snapshot is incomplete.')
        signatures = []
        for item in records:
            relative = Path(item['file'])
            path = root / relative
            if relative.is_absolute() or '..' in relative.parts or path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                raise ValueError('Invalid verifier asset path.')
            stat = path.stat()
            if stat.st_size != item['bytes'] or stat.st_size <= 0:
                raise ValueError('The speech verifier asset size changed.')
            signatures.append((item['file'], stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, item['sha256']))
        signature = (str(root), manifest_path.read_bytes(), tuple(signatures))
        if _ASSET_CHECK != signature:
            for item in records:
                actual = _digest(root / item['file'])
                if actual != item['sha256'] or (item['file'] == 'model.safetensors' and actual != VERIFIER_WEIGHTS_SHA256):
                    raise ValueError('A speech verifier asset failed its pinned integrity check.')
            _ASSET_CHECK = signature
        return root
    except (OSError, ValueError, TypeError, KeyError) as exc:
        raise SpeechAdherenceError('VERIFIER_UNAVAILABLE', 'The pinned speech verifier is missing, incomplete or changed. Retry Qwen Install; no unverified recovery was accepted.') from exc


def _transcribe_unprompted(audio, assets: Path) -> str:
    """The recognizer receives audio only: no source text, prompt or prior context."""
    import torch
    from transformers import StoppingCriteria, StoppingCriteriaList, WhisperForConditionalGeneration, WhisperProcessor

    started = time.monotonic()

    class Deadline(StoppingCriteria):
        def __call__(self, input_ids, scores, **kwargs):
            return time.monotonic() - started >= MAX_VERIFICATION_SECONDS

    processor = model = inputs = generated = None
    try:
        processor = WhisperProcessor.from_pretrained(str(assets), local_files_only=True)
        model = WhisperForConditionalGeneration.from_pretrained(
            str(assets), local_files_only=True, use_safetensors=True,
            dtype=torch.float32, attn_implementation='eager',
        ).to('cpu').eval()
        model.generation_config.forced_decoder_ids = None
        inputs = processor(audio, sampling_rate=16000, return_tensors='pt', return_attention_mask=True)
        with torch.inference_mode():
            generated = model.generate(
                input_features=inputs.input_features, attention_mask=inputs.attention_mask,
                do_sample=False, num_beams=1, max_new_tokens=256,
                return_timestamps=False, return_dict_in_generate=True,
                stopping_criteria=StoppingCriteriaList([Deadline()]),
            )
        if time.monotonic() - started >= MAX_VERIFICATION_SECONDS:
            raise SpeechAdherenceError('VERIFIER_TIMEOUT', 'Speech verification reached its time limit. The recovered audio was not made playable.')
        # Whisper's plain tensor return strips EOS during segment processing.
        # The structured short-form return retains the actual decoder sequence.
        if generated.sequences[0, -1].item() != model.generation_config.eos_token_id:
            raise SpeechAdherenceError('VERIFIER_INCOMPLETE', 'Speech verification did not finish its transcript. The recovered audio was not made playable.')
        return processor.batch_decode(generated.sequences, skip_special_tokens=True)[0]
    finally:
        # Keep only an asset-integrity signature between calls, never model weights.
        generated = inputs = model = processor = None
        gc.collect()


def verify_recovered_speech(audio, rate: int, source: str, language: str) -> dict:
    """Accept a candidate only when independent ASR agrees with every source word."""
    if str(language).strip().lower().replace('_', '-') not in ('english', 'en', 'en-us', 'en-gb'):
        raise SpeechAdherenceError('VERIFIER_UNSUPPORTED_LANGUAGE', 'Automatic alignment recovery currently verifies English only. This source remains unplayable; no language or timing was substituted.')
    if not isinstance(source, str) or not 0 < len(source) <= MAX_SOURCE_CHARACTERS or not lexical_words(source):
        raise SpeechAdherenceError('VERIFIER_INVALID_SOURCE', 'The source cannot be independently verified for this recovery.')
    import numpy as np
    from scipy.signal import resample_poly
    samples = np.asarray(audio, dtype=np.float32)
    if isinstance(rate, bool) or not isinstance(rate, int) or rate <= 0 or samples.ndim != 1 or not len(samples) or not np.isfinite(samples).all():
        raise SpeechAdherenceError('VERIFIER_INVALID_AUDIO', 'The audio cannot be independently verified for this recovery.')
    duration = len(samples) / rate
    if duration > MAX_AUDIO_SECONDS:
        raise SpeechAdherenceError('VERIFIER_AUDIO_TOO_LONG', 'Automatic alignment recovery verifies at most 30 seconds of audio. This passage remains unplayable; no audio was truncated.')
    if not np.any(samples):
        raise SpeechAdherenceError('ADHERENCE_MISMATCH', 'The generated audio is silent. It was not made playable.')
    assets = verifier_assets()
    divisor = math.gcd(rate, 16000)
    resampled = samples if rate == 16000 else resample_poly(samples, 16000 // divisor, rate // divisor).astype(np.float32, copy=False)
    started = time.monotonic()
    try:
        recognized = _transcribe_unprompted(resampled, assets)
    except SpeechAdherenceError:
        raise
    except Exception as exc:
        # Third-party errors may contain decoded/source snippets. Keep them local.
        raise SpeechAdherenceError('VERIFIER_UNAVAILABLE', 'Independent speech verification failed. The recovered audio was not made playable; retry the selected model.') from exc
    if not transcript_agrees(source, recognized):
        raise SpeechAdherenceError('ADHERENCE_MISMATCH', 'Independent speech recognition did not match every source word. The source position was retained and the recovered audio was not made playable.')
    return {
        'method': 'independent-unprompted-asr-lexical-agreement',
        'repository': VERIFIER_REPOSITORY, 'revision': VERIFIER_REVISION,
        'precision': 'float32', 'device': 'cpu', 'language': 'English',
        'sourcePromptUsed': False, 'completeLexicalAgreement': True,
        'wordCount': len(lexical_words(source)),
        'sourceSha256': hashlib.sha256(source.encode('utf-8')).hexdigest(),
        'pcmFloat32Sha256': hashlib.sha256(samples.astype('<f4', copy=False).tobytes()).hexdigest(),
        'verificationSeconds': round(time.monotonic() - started, 6),
        'scope': 'ASR agreement is a conservative check, not proof of pronunciation or audible playback.',
    }
