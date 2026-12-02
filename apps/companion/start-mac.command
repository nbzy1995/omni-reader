#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

pause_on_error() {
  result=$?
  if [ "$result" -eq 130 ]; then
    echo "Omni Reader companion stopped." >&2
  elif [ "$result" -ne 0 ]; then
    echo "Omni Reader companion could not start. See the bootstrap error above." >&2
    if [ -t 0 ] && [ "${1:-}" != "--check" ] && [ "${1:-}" != "--resolve-json" ]; then
      read -r -p "Press Return to close this window. " || true
    fi
  fi
  exit "$result"
}
trap 'pause_on_error "${1:-}"' EXIT

# The controller may be an unsupported/default/Rosetta Python: it runs only the
# stdlib helper. bootstrap.py separately probes every *selected* Python and
# retains arch -arm64 in all Apple Silicon execution commands.
cadence_home="${HOME:-}"
if [ -z "$cadence_home" ]; then cadence_home=~; fi
cadence_uv_root="${UV_PYTHON_INSTALL_DIR:-${XDG_DATA_HOME:-${cadence_home}/.local/share}/uv/python}"
for cadence_controller in \
  "${CADENCE_PYTHON:-}" python3 python3.12 python3.11 python3.10 \
  "${cadence_home}/.local/bin/python3.12" /opt/homebrew/bin/python3.12 \
  /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.11/bin/python3 \
  /Library/Frameworks/Python.framework/Versions/3.10/bin/python3 \
  "$cadence_uv_root"/cpython-3.12*-*/bin/python3 \
  "$cadence_uv_root"/cpython-3.11*-*/bin/python3 \
  "$cadence_uv_root"/cpython-3.10*-*/bin/python3; do
  if [ -z "$cadence_controller" ] || ! command -v "$cadence_controller" >/dev/null 2>&1; then
    continue
  fi
  if "$cadence_controller" -I -B -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,8) else 1)' >/dev/null 2>&1; then
    "$cadence_controller" -I -B bootstrap.py "$@"
    exit $?
  fi
done

echo "Bootstrap failed: no runnable Python was found for read-only discovery." >&2
echo "Install native Python 3.12 or set CADENCE_PYTHON to its executable; existing environments were not changed." >&2
exit 1
