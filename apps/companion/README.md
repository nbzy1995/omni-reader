# Native speech companion

The companion manages local Kokoro and Qwen installations for the reader. It runs
on loopback, launches model computation in child processes, and exposes the same
Install, Load, Unload, Remove, and Cancel actions for each supported native model.

## Start

Use Python 3.10–3.12; Python 3.12 is recommended. The current installer supports
Apple Silicon macOS and Linux on x64/ARM64. Intel macOS and Windows are not packaged.
These are the installer's platform checks, not a claim that every supported device
has passed real-model performance testing.

On macOS, open `start-mac.command` in this directory. It creates a local virtual
environment, installs the lightweight HTTP dependencies, and starts the companion
at `http://127.0.0.1:8765`.

To start manually, open a terminal in the folder containing this README. In a Git
checkout that folder is `apps/companion`; in the downloaded ZIP it is the extracted
`cadence-local-bridge` folder. Run:

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python bridge.py
```

Keep that process running. In the reader, select a native model and use **Install**.
The manager installs its pinned dependencies and model snapshot, loads that model,
and checks fresh speech and word timing before reporting **Ready**. Installing the
companion itself remains an external bootstrap step in this prototype.

When developing from the full repository, the web server also provides `/bridge`
through a local stdio child process. It uses `apps/companion/.venv/bin/python`, or `CADENCE_PYTHON` when
explicitly configured. Use either the development bridge or the separately running
HTTP companion for one model store; concurrent managers cannot mutate the same
shared runtime.

## Model storage and resource use

Model files are stored under `~/Library/Application Support/Cadence/models` on
macOS, or `$XDG_DATA_HOME/cadence/models` on Linux (default:
`~/.local/share/cadence/models`). Set `CADENCE_MODEL_HOME` to use another directory.

The manager permits one model job and one resident TTS runtime. Switching models
stops the previous runtime before loading the selected one. Qwen additionally uses
a forced-alignment process. Compatible dependency environments, download caches,
and aligner weights are shared under `.runtimes` in the model store.

**Unload** stops the selected model's processes and keeps its installation.
**Remove** deletes the selected model's files; shared environments and caches are
retained because other installed models may use them. Failed or canceled installs
retain reusable downloads but are not reported as ready. The manager does not
substitute another model, device, or precision to reduce resource use.

The current manager has no idle-unload policy or disk quota. Model memory needs and
inference speed depend on the selected model and device; continuous playback is
not guaranteed for fresh generation. See [current status](https://github.com/nbzy1995/cadence-reader/blob/main/docs/operations/verification.md)
for the reader's remaining performance work.

## Configuration

Set these variables before starting the companion:

| Variable                  | Default                                          | Purpose                                                       |
| ------------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| `CADENCE_PORT`            | `8765`                                           | Loopback HTTP port.                                           |
| `CADENCE_ALLOWED_ORIGINS` | localhost and `127.0.0.1` on ports 3000 and 5173 | Comma-separated exact reader origins; no wildcard.            |
| `CADENCE_MODEL_HOME`      | Platform data directory                          | Managed installation storage.                                 |
| `CADENCE_TORCH_THREADS`   | `4`                                              | Torch CPU thread setting.                                     |
| `CADENCE_KOKORO_DEVICE`   | `cpu`                                            | Explicit Kokoro device: `cpu`, `mps`, or `cuda:N`.            |
| `CADENCE_QWEN_DEVICE`     | `cpu`                                            | Explicit Qwen device.                                         |
| `CADENCE_QWEN_DTYPE`      | `bfloat16`                                       | Explicit Qwen precision: `float32`, `bfloat16`, or `float16`. |

For a hosted reader, add its exact HTTPS origin to `CADENCE_ALLOWED_ORIGINS` and
restart. Browser restrictions on reaching loopback from HTTPS vary; the native
companion is optional and browser models do not require it.

Model identities and revisions are defined in [model_catalog.py](model_catalog.py).
The associated package and snapshot provenance is recorded in
[model-provenance.json](model-provenance.json). Dependency requirements are pinned
at the direct-package level; this is not a fully hashed transitive Python lockfile.

## Verify

The lifecycle tests are included in the
[Git repository](https://github.com/nbzy1995/cadence-reader), not in the companion
download. From the repository root, with the lightweight dependencies installed:

```sh
apps/companion/.venv/bin/python -B -m unittest discover -s apps/companion/tests -v
```

These tests exercise lifecycle transitions, isolation, cancellation, model identity,
HTTP validation, and resource ownership using fake runtimes. They do not download
weights, execute model inference, or establish playback performance.
