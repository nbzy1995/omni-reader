"""Bounded diagnostics for public dependency/install failures (never source text)."""
from __future__ import annotations

import platform
from pathlib import Path
import re
import sys

DIAGNOSTIC_LIMIT = 12_000


def runtime_facts() -> dict:
    return {'python': platform.python_version(), 'platform': sys.platform,
            'machine': platform.machine(), 'supportedPython': '3.10–3.12'}


def diagnostic_text(value: str, limit: int = DIAGNOSTIC_LIMIT) -> str:
    """Bound fixed public installer output; never pass narration text here."""
    value = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', str(value))
    value = value.replace(str(Path.home()), '~')
    value = re.sub(r'(https?://)[^\s/@]+:[^\s/@]+@', r'\1[redacted]@', value)
    value = re.sub(r'(?i)([?&](?:token|access_token|auth|signature|x-amz-signature)=)[^&\s]+', r'\1[redacted]', value)
    value = re.sub(r'\bhf_[A-Za-z0-9]{8,}\b', '[redacted]', value)
    return value[-limit:].strip()


def failure_summary(output: str) -> str:
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    errors = [line for line in lines if 'ERROR:' in line or 'Error:' in line or 'error:' in line]
    return (errors[-1] if errors else lines[-1] if lines else 'The installer returned no diagnostic output.')[:700]
