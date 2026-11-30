#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

pause_on_error() {
  result=$?
  if [ "$result" -eq 130 ]; then
    echo "Cadence stopped."
  elif [ "$result" -ne 0 ]; then
    echo
    echo "Cadence could not start. The error above explains which step failed."
    echo "Setup instructions are in README.md beside this launcher."
    if [ -t 0 ]; then
      read -r -p "Press Return to close this window. " || true
    fi
  fi
  exit "$result"
}
trap pause_on_error EXIT

# Kokoro 0.9.4 requires Python >=3.10,<3.13; prefer a supported 3.12 interpreter.
if [ ! -x .venv/bin/python ]; then
  cadence_python=""
  for candidate in python3.12 python3.11 python3.10 python3; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; raise SystemExit(0 if (3,10) <= sys.version_info[:2] < (3,13) else 1)' >/dev/null 2>&1; then
      cadence_python="$candidate"
      break
    fi
  done
  if [ -z "$cadence_python" ]; then
    echo "Python 3.10, 3.11, or 3.12 is required. Python 3.12 is recommended."
    echo "Install it from https://www.python.org/downloads/macos/ and launch this file again."
    exit 1
  fi
  "$cadence_python" -m venv .venv
fi

if ! .venv/bin/python -c 'import sys; raise SystemExit(0 if (3,10) <= sys.version_info[:2] < (3,13) else 1)'; then
  echo "This .venv uses an unsupported Python version. Rename it, then launch again with Python 3.12 installed."
  exit 1
fi

# A successful-install marker permits recovery after an interrupted first run.
requirements_hash=$(.venv/bin/python -c 'import hashlib,pathlib; print(hashlib.sha256(pathlib.Path("requirements.txt").read_bytes()).hexdigest())')
installed_hash=""
if [ -f .venv/.cadence-requirements-sha256 ]; then
  installed_hash=$(cat .venv/.cadence-requirements-sha256)
fi
if [ "$requirements_hash" != "$installed_hash" ]; then
  echo "Installing the lightweight Cadence companion. This first step needs internet access."
  .venv/bin/python -m pip install -r requirements.txt
  printf '%s\n' "$requirements_hash" > .venv/.cadence-requirements-sha256
fi

export ORT_DISABLE_TELEMETRY=1
export HF_HUB_DISABLE_TELEMETRY=1
echo "Cadence local speech is starting at http://127.0.0.1:8765"
echo "Use the reader's model manager to install and load Kokoro or Qwen."
echo "Keep this Terminal window open. Press Control-C to stop."
.venv/bin/python bridge.py
