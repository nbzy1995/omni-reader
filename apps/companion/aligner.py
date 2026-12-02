"""Optional Qwen forced-alignment worker. Install in a SEPARATE virtual environment."""
from __future__ import annotations
import base64
import hashlib
import io
import math
import os
import re
import threading
import unicodedata
os.environ['ORT_DISABLE_TELEMETRY'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

app = FastAPI(title='Cadence Qwen forced aligner')
LOCK = threading.Lock()
MODEL = None


class AlignmentTimingError(ValueError):
    code = 'ALIGNMENT_INVALID_INTERVAL'

    def __init__(self, start: int, end: int, reason: str = 'invalid'):
        self.source_range = {'charStart': start, 'charEnd': end}
        self.reason = reason
        super().__init__(f'The forced aligner returned a nonfinite, zero-length, reversed, or out-of-audio word interval at UTF-16 offsets {start}–{end}. The source position was not skipped.')

class AlignRequest(BaseModel):
    text: str = Field(min_length=1, max_length=8000)
    audioBase64: str = Field(max_length=40_000_000)
    language: str = 'English'


def utf16(text, offset):
    return len(text[:offset].encode('utf-16-le')) // 2


def alignment_input_text(text: str, language: str = 'English') -> str:
    """Expose joined word boundaries only to Qwen's whitespace tokenizer.

    qwen-asr 0.0.6 splits whitespace before deleting punctuation, which joins
    ``turned—slowly—and`` into ``turnedslowlyand``. Separate punctuation runs
    between letters without rewriting source or guessing word timestamps.
    Numeric punctuation and the Japanese/Korean tokenizers are left unchanged.
    Internal curly apostrophes use the mapper's existing ASCII equivalent.
    """
    if language.casefold() in ('japanese', 'korean'):
        return text

    def letter(character):
        return unicodedata.category(character)[0] in ('L', 'M')

    result = []
    cursor = 0
    while cursor < len(text):
        character = text[cursor]
        if (character in ("'", '’', '‘') and cursor and cursor + 1 < len(text)
                and letter(text[cursor - 1]) and letter(text[cursor + 1])):
            result.append("'")
            cursor += 1
            continue
        if unicodedata.category(character).startswith('P'):
            end = cursor + 1
            while end < len(text) and unicodedata.category(text[end]).startswith('P'):
                end += 1
            punctuation = text[cursor:end]
            if cursor and end < len(text) and letter(text[cursor - 1]) and letter(text[end]):
                result.append(f' {punctuation} ')
            else:
                result.append(punctuation)
            cursor = end
            continue
        result.append(character)
        cursor += 1
    return ''.join(result)


def source_timings(text, words, duration=None):
    """Map aligner words to original source; reject missing or changed lexical text."""
    timings, mapped_words = [], []
    cursor, normalized_cursor = 0, 0
    equivalents = str.maketrans({'’': "'", '‘': "'", '“': '"', '”': '"'})
    # Case folding can expand one source character (İ, ß). Keep the original
    # offsets rather than indexing the expanded normalized string as source.
    normalized_parts, source_starts, source_ends = [], [], []
    for index, character in enumerate(text):
        folded = character.translate(equivalents).casefold()
        normalized_parts.append(folded)
        source_starts.extend([index] * len(folded))
        source_ends.extend([index + 1] * len(folded))
    normalized = ''.join(normalized_parts)
    for item in words:
        word = item.text if hasattr(item, 'text') else item['text']
        start_time = item.start_time if hasattr(item, 'start_time') else item['start_time']
        end_time = item.end_time if hasattr(item, 'end_time') else item['end_time']
        needle = word.translate(equivalents).casefold().strip()
        if not needle or not re.search(r'\w', needle):
            continue
        normalized_start = normalized.find(needle, normalized_cursor)
        normalized_end = normalized_start + len(needle)
        if normalized_start < 0:
            raise ValueError('Aligner text could not be mapped to the exact source. No estimated timing was substituted.')
        start, end = source_starts[normalized_start], source_ends[normalized_end - 1]
        if re.search(r'\w', text[cursor:start]) or start < cursor or (normalized_start and source_starts[normalized_start - 1] == start) or (normalized_end < len(normalized) and source_ends[normalized_end] == end):
            raise ValueError('Aligner text could not be mapped to complete original characters. No estimated timing was substituted.')
        mapped_words.append((start, end, start_time, end_time))
        cursor, normalized_cursor = end, normalized_end
    # A collapsed early interval must not conceal a later missing source word.
    # Establish complete lexical coverage before classifying timing failures.
    if re.search(r'\w', text[cursor:]):
        raise ValueError('The forced aligner did not cover the complete source text.')
    previous_time = 0.0
    first_zero = None
    for start, end, start_time, end_time in mapped_words:
        start_time, end_time = float(start_time), float(end_time)
        reason = None
        if not math.isfinite(start_time + end_time):
            reason = 'nonfinite'
        elif start_time < previous_time or end_time < start_time:
            reason = 'reversed'
        elif duration is not None and end_time > duration + .001:
            reason = 'outside-audio'
        if reason:
            raise AlignmentTimingError(utf16(text, start), utf16(text, end), reason)
        if start_time == end_time and first_zero is None:
            first_zero = AlignmentTimingError(utf16(text, start), utf16(text, end), 'zero-duration')
        timings.append({'start': start_time, 'end': end_time, 'charStart': utf16(text, start), 'charEnd': utf16(text, end)})
        previous_time = start_time
    # Nonfinite/reversed/out-of-audio intervals anywhere still fail closed.
    if first_zero:
        first_zero.positive_intervals = [item for item in timings if item['end'] > item['start']]
        raise first_zero
    return timings


RECOVERY_PADDING_MS = (40, 20, 60)


def recover_source_timings(text, rate, frames, *, align_waveform, verify_speech,
                           validate_intervals, progress):
    """Retry a quantized zero interval with real alignment, never invented times.

    ``align_waveform`` returns real model output after prepending exactly the
    requested number of zero samples. Only timestamps are shifted back; the
    audible PCM is never padded, cropped, regenerated or otherwise changed.
    A recovered candidate also needs independent unprompted ASR agreement.
    The injected callbacks keep this policy testable without model downloads.
    """
    duration = frames / rate

    def mapped(words, padding_frames=0):
        shifted = []
        offset = padding_frames / rate
        for item in words:
            read = (lambda key: getattr(item, key)) if hasattr(item, 'text') else item.__getitem__
            shifted.append({'text': read('text'), 'start_time': float(read('start_time')) - offset,
                            'end_time': float(read('end_time')) - offset})
        try:
            timings = source_timings(text, shifted, duration)
        except AlignmentTimingError as error:
            if error.reason == 'zero-duration':
                # A collapsed token must not prevent checking the PCM of the
                # other positive spans. Known silent lexical spans stay errors.
                validate_intervals(error.positive_intervals)
            raise
        validate_intervals(timings)
        return timings

    try:
        return {'timings': mapped(align_waveform(0)), 'timing': 'forced-alignment'}
    except AlignmentTimingError as error:
        # Missing/changed source words, nonfinite values, reversed boundaries and
        # silent lexical intervals are not this quantization recovery's scope.
        if error.reason != 'zero-duration':
            raise
        original_error = error
    attempts = []
    for attempt, milliseconds in enumerate(RECOVERY_PADDING_MS, 1):
        padding_frames = round(rate * milliseconds / 1000)
        progress({'phase': 'alignment', 'component': 'aligner', 'attempt': attempt,
                  'maxAttempts': len(RECOVERY_PADDING_MS),
                  'message': f'Re-aligning the same audio ({attempt}/{len(RECOVERY_PADDING_MS)}). No source word was skipped.'})
        try:
            timings = mapped(align_waveform(padding_frames), padding_frames)
        except ValueError as error:
            attempts.append({'attempt': attempt, 'paddingFrames': padding_frames,
                             'outcome': 'rejected', 'reason': getattr(error, 'reason', 'source-mapping')})
            continue
        progress({'phase': 'alignment', 'component': 'verifier',
                  'message': 'Checking recovered speech against every source word.'})
        # The verifier receives the ORIGINAL PCM and no transcript prompt. A
        # mismatch/unavailable verifier fails the request; trying other timing
        # offsets cannot repair a genuine source/adherence discrepancy.
        try:
            verification = verify_speech()
        except Exception as error:
            error.source_range = original_error.source_range
            error.recovery_attempts = attempts + [{'attempt': attempt, 'paddingFrames': padding_frames,
                                                  'outcome': 'unverified', 'reason': getattr(error, 'code', 'verification-failed')}]
            raise
        if not verification.get('completeLexicalAgreement'):
            error = ValueError('Independent speech verification did not approve the recovered audio.')
            error.code = 'ADHERENCE_UNVERIFIED'
            raise error
        attempts.append({'attempt': attempt, 'paddingFrames': padding_frames, 'outcome': 'accepted'})
        return {'timings': timings, 'timing': 'forced-alignment', 'alignmentRecovery': {
            'method': 'same-pcm-leading-silence-realignment', 'sampleRate': rate,
            'paddingFrames': padding_frames, 'timestampOffsetSeconds': padding_frames / rate,
            'attempts': attempts, 'maxAttempts': len(RECOVERY_PADDING_MS),
            'originalSourceRange': original_error.source_range,
            'audiblePcmChanged': False, 'verification': verification,
        }}
    # Only complete source mappings whose sole remaining defect is collapsed
    # word time may enter coarse playback. This creates NO word/sentence times.
    # Any mapping, silent-interval, or other timing failure remains an error.
    if all(item['reason'] == 'zero-duration' for item in attempts):
        progress({'phase': 'alignment', 'component': 'verifier',
                  'message': 'Checking every source word before passage playback without word timing.'})
        try:
            verification = verify_speech()
            if (verification.get('method') != 'independent-unprompted-asr-lexical-agreement'
                    or verification.get('completeLexicalAgreement') is not True
                    or verification.get('sourcePromptUsed') is not False
                    or verification.get('sourceSha256') != hashlib.sha256(text.encode('utf-8')).hexdigest()):
                error = ValueError('Independent speech verification did not approve this exact source. Passage audio was not made playable.')
                error.code = 'ADHERENCE_UNVERIFIED'
                raise error
        except Exception as error:
            error.source_range = original_error.source_range
            error.recovery_attempts = attempts
            raise
        return {'timings': [], 'timing': 'verified-passage', 'passageFallback': {
            'reason': 'word-alignment-unavailable', 'granularity': 'passage',
            'charStart': 0, 'charEnd': utf16(text, len(text)), 'verification': verification,
        }, 'alignmentRecovery': {
            'method': 'verified-passage-after-collapsed-word-timing',
            'attempts': attempts, 'maxAttempts': len(RECOVERY_PADDING_MS),
            'originalSourceRange': original_error.source_range,
            'audiblePcmChanged': False,
        }}
    original_error.recovery_attempts = attempts
    raise original_error


@app.get('/health')
def health():
    return {'ok': True, 'service': 'Cadence Qwen forced aligner'}


@app.post('/align')
def align(body: AlignRequest):
    return align_request(body)


def align_request(body: AlignRequest, progress=lambda _: None):
    global MODEL
    import numpy as np
    import soundfile as sf
    import torch
    from qwen_asr import Qwen3ForcedAligner
    from huggingface_hub import snapshot_download
    try:
        with LOCK:
            if MODEL is None:
                device = os.getenv('CADENCE_ALIGNER_DEVICE', 'cuda:0' if torch.cuda.is_available() else 'cpu')
                torch.set_num_threads(int(os.getenv('CADENCE_TORCH_THREADS', '4')))
                dtype_name = os.getenv('CADENCE_ALIGNER_DTYPE', 'bfloat16' if device == 'cpu' or device.startswith('cuda') else 'float32').lower()
                dtypes = {'bfloat16': torch.bfloat16, 'float32': torch.float32, 'float16': torch.float16}
                if dtype_name not in dtypes:
                    raise ValueError('CADENCE_ALIGNER_DTYPE must be bfloat16, float32, or float16.')
                model_path = os.getenv('CADENCE_ALIGNER_MODEL_PATH') or snapshot_download('Qwen/Qwen3-ForcedAligner-0.6B', allow_patterns=['*.json', '*.txt', '*.safetensors'], local_files_only=os.getenv('HF_HUB_OFFLINE') == '1')
                MODEL = Qwen3ForcedAligner.from_pretrained(model_path, dtype=dtypes[dtype_name], device_map=device)
            original_wav = base64.b64decode(body.audioBase64, validate=True)
            audio, rate = sf.read(io.BytesIO(original_wav))
            if audio.ndim > 1:
                audio = audio.mean(axis=1)
            audio = np.asarray(audio)
            if not len(audio) or not np.isfinite(audio).all() or not np.any(audio):
                error = ValueError('The generated audio is empty, nonfinite or silent. It was not made playable.')
                error.code = 'ALIGNMENT_INVALID_AUDIO'
                raise error

            def align_waveform(padding_frames):
                samples = np.pad(audio, (padding_frames, 0)) if padding_frames else audio
                result = MODEL.align(audio=(samples, rate), text=alignment_input_text(body.text, body.language), language=body.language)
                # Qwen's official API returns one alignment object per input.
                first = result[0]
                words = first.items if hasattr(first, 'items') and not isinstance(first, dict) else first
                return words.get('items', words.get('words', [])) if isinstance(words, dict) else words

            def validate_intervals(timings):
                for item in timings:
                    start, end = max(0, math.floor(item['start'] * rate)), min(len(audio), math.ceil(item['end'] * rate))
                    if end <= start or not np.any(audio[start:end]):
                        raise AlignmentTimingError(item['charStart'], item['charEnd'], 'silent-interval')

            def verify_speech():
                from speech_adherence import verify_recovered_speech
                return verify_recovered_speech(audio, rate, body.text, body.language)

            result = recover_source_timings(body.text, rate, len(audio), align_waveform=align_waveform,
                                            verify_speech=verify_speech, validate_intervals=validate_intervals,
                                            progress=progress)
            if result.get('passageFallback'):
                # Bind the verifier result to the unchanged WAV transported to
                # the reader. A PCM hash alone cannot validate its container.
                result['passageFallback']['verification']['audioSha256'] = hashlib.sha256(original_wav).hexdigest()
            return result
    except Exception as exc:
        failure = HTTPException(422, f'{type(exc).__name__}: {exc}')
        for field in ('code', 'source_range', 'reason', 'recovery_attempts'):
            if hasattr(exc, field):
                setattr(failure, field, getattr(exc, field))
        raise failure from exc


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='127.0.0.1', port=int(os.getenv('CADENCE_ALIGNER_PORT', '8766')))
