# Native speech companion

The companion manages local Kokoro and Qwen installations for the reader. It runs
on loopback, launches model computation in child processes, and exposes the same
Install, Load, Unload, Remove, and Cancel actions for each supported native model.

## Start

Use Python 3.10–3.12; Python 3.12 is recommended. The current installer supports
Apple Silicon macOS and Linux on x64/ARM64. Intel macOS and Windows are not packaged.
These are the installer's platform checks, not a claim that every supported device
has passed real-model performance testing.

On macOS, open `start-mac.command` in this directory. The launcher checks both the
physical Mac and the architecture of the Python it executes. On Apple Silicon,
Python must execute as arm64, including when Terminal or the discovery interpreter
runs under Rosetta. A universal Python is launched explicitly with `arch -arm64`;
an Intel-only Python is rejected.

Discovery checks supported interpreters on PATH and already installed uv Python
directories, preferring 3.12. It respects `UV_PYTHON_INSTALL_DIR` and `XDG_DATA_HOME`,
so an installed native uv Python can be found without adding it to PATH. Discovery
does not invoke uv, download Python, or change global Python. The directory rules
follow [uv's documented storage locations](https://docs.astral.sh/uv/reference/storage/).
Rosetta detection uses Apple's documented
[`sysctl.proc_translated`](https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment).
If the process architecture and both sysctl reads cannot establish Apple Silicon,
discovery tries the bounded `/usr/bin/arch -arm64 /usr/bin/true` executable probe.
Only successful ARM execution establishes arm64; denied execution, rejection or
timeout does not. An x86_64 controller on that established ARM host is reported as
translated. The selected Python still has to pass its own native execution probe.

`CADENCE_PYTHON` selects an exact bootstrap interpreter, including a path with
spaces. An unavailable, unsupported, or Intel-only override fails explicitly; it
does not fall back to another interpreter. A base interpreter creates the isolated
companion environment. An explicitly selected external virtualenv is used only
when its architecture, Python version, and pinned companion dependencies validate;
the launcher does not install packages into that external environment.

For a new environment or migration, the launcher builds under
`.cadence-environments/`, verifies the native interpreter and lightweight
dependencies, then selects it through a `.venv` symlink. Its actual directory stays
in place so virtualenv shebangs remain valid. An existing incompatible or incomplete
`.venv` is preserved at `.venv-backup-<timestamp>-<id>` only after the replacement
passes verification. A failure before promotion leaves the original untouched;
failed promotion restores it. The owned bootstrap root is canonicalized before
deriving staging, active and backup paths, including macOS `/var`/`/private/var`
aliases. Rollback removes only its own selected symlink; an unexpected replacement
is left untouched with the original backup retained. Model weights and managed model environments are
separate and are not moved by this bootstrap. To reverse a completed migration,
stop both companion transports, move the current `.venv` symlink aside, and rename
the chosen backup to `.venv`; retain the new target directory until review is done.
After setup, the HTTP companion starts at `http://127.0.0.1:8765`.

To start manually, open a terminal in the folder containing this README. In a Git
checkout that folder is `apps/companion`; in the downloaded ZIP it is the extracted
`cadence-local-bridge` folder. Run:

```sh
bash start-mac.command --check
bash start-mac.command
```

Keep that process running. In the reader, select a native model and use **Install**.
The manager installs its pinned dependencies and model snapshot, loads that model,
and checks fresh speech and its timing mode before reporting **Ready**. Installing the
companion itself remains an external bootstrap step in this prototype.

When developing from the full repository, the web server also provides `/bridge`
through a local stdio child process. It resolves the same prepared interpreter and
native launch command through `start-mac.command --resolve-json`, including the
same `CADENCE_PYTHON` policy. This read-only route never prepares or migrates an
environment; run the launcher first when it reports setup or migration required.
Use either the development bridge or the separately running
HTTP companion for one model store; concurrent managers cannot mutate the same
shared runtime.

### Diagnose bootstrap and installation

`bash apps/companion/start-mac.command --check` reports the physical architecture,
controller/Rosetta state, existing environment, executed candidate architecture,
selected interpreter, and proposed action. It does not create caches, environments,
markers, backups, or packages. A valid candidate with no compatible prepared
environment reports `prepared ready: false`; it does not imply a model or companion
is ready. An incompatible existing `.venv` and the planned native replacement are
both reported. An unsupported default alone does not establish why a model failed.
`/health` and model-state replies include the actual Python version, platform,
and architecture. The development `/bridge` needs an existing companion `.venv`
or validated explicit external virtualenv; it does not create that environment.

Preparation reports separate dependencies, snapshot download, verification, model
load, fresh speech, and alignment stages. File counts describe only the current
snapshot stage. Dependency installation and inference have no invented percentage.
On failure, **Failure details** includes the phase/component, error code, Python
version, and bounded installer diagnostics. The manager keeps one private
`last-error.json` per model so a bridge restart does not erase the failure; Retry
clears it and reuses completed downloads. Narration text is not included in those
installer logs. Word playback requires positive-duration, monotonic source timing.
The explicitly labeled verified-passage path below carries no word timestamps;
other invalid intervals fail with source UTF-16 offsets, without skipping words.

An incompatible shared TTS/aligner environment is also rejected before execution.
Use explicit **Install** to repair managed runtime dependencies or verifier assets;
**Load** does not download them. The UI routes repairable interpreter/verifier
failures to Install instead of repeatedly loading the same broken environment.

### Process observation and cleanup

Interpreter discovery and model-process control are separate gates. Before a native
install, load, or benchmark, the process owner checks `ps` observation and runs one
short, harmless child to verify session creation, owned signals and reaping. If
`ps` is denied, even that child is not launched. No inference or model installation
starts through this gate while control is unavailable.

Use the supported interpreter selected by bootstrap to diagnose this independently:

```sh
/path/to/native/python3.12 apps/companion/owned_process.py --check
```

The JSON distinguishes `ready` from `heavyProcessStarted` (always false for this
command). `PROCESS_OBSERVATION_UNAVAILABLE` records denied/malformed observation;
`PROCESS_CLEANUP_UNVERIFIED` means an existing owner's cleanup is unresolved.
Run the local companion in a normal supported local session that permits process
observation and owned signals, then repeat this check before Install or Load.
The check does not bypass denied permissions or substitute zero measurements.

The shared owner retains its original child without reaping until fresh process
observation shows no live members in its inherited group. Only then is the exit
status consumed. Ordinary `poll`/`wait` include that cleanup and never authorize a
signal to a formerly owned, potentially reused group number. On Darwin, an
`ESRCH` lookup can be reconciled only with a fresh exact zombie/parent/group row.
The implementation requires default `SIGCHLD`, no external child reaper and no
daemonizing worker that escapes its inherited group. It does not adopt processes
started elsewhere. Python 3.12's [`os.waitid`](https://docs.python.org/3.12/library/os.html#os.waitid)
is unavailable on macOS; this implementation does not depend on it.

If observation disappears during work, the owner attempts bounded cleanup only
while ownership can be established, retains unresolved ownership, and blocks new
native work. The manager reports an error, retains the runtime and model-store
lock, and publishes Cancelled/Unloaded only after verified cleanup. State remains
readable and non-ready. An explicit lifecycle retry attempts retained cleanup
before starting another model operation; it does not discard the old handle or
infer success from a stopped leader alone.

### Bounded alignment recovery

Qwen's forced aligner can return a zero-duration lexical interval even when the
word is present in the audio. The upstream report is
[Qwen3-ASR #197](https://github.com/QwenLM/Qwen3-ASR/issues/197); a collapsed timing
alone does not establish that speech omitted the word.

The aligner receives punctuation boundaries between joined source lexemes such as
`turned—slowly—and`, `one,two`, or `one(two)`. Punctuation and source characters are
retained; only the aligner input gains spaces, and internal curly apostrophes use
its existing ASCII equivalent. TTS receives the original text. Mapping always
uses original UTF-16 offsets. Numeric punctuation and the specialized Japanese and
Korean tokenizers are not rewritten; unsupported mappings still fail closed.

Only an initial zero-duration failure is eligible for recovery. Complete lexical
coverage is checked before classifying that failure, and positive-duration spans
are checked against PCM even when another word has a collapsed interval. The companion
re-runs the same pinned aligner at most three times with 40, 20 and 60 ms of leading
silence in its alignment input. Returned times are transformed by subtracting the
exact added sample duration, then checked against all original source words and
the original PCM. Times are not clamped or widened. The audible WAV is unchanged.
Missing/changed words, reversed or out-of-bounds intervals and silent lexical
intervals remain failures. This retry policy is an application experiment, not an
upstream-recommended decoding fix.

A positive retried alignment also needs agreement from independent, unprompted
`openai/whisper-base.en` recognition. Qwen **Install** explicitly downloads its
pinned 294,340,404-byte snapshot into shared `verifier-assets`; no new Python
dependency is needed. The verifier receives only original audio, never the source
as a prompt. Comparison ignores case, canonical Unicode representation and
punctuation, but rejects omitted, added, repeated or substituted words. The ASR
model uses CPU float32, is loaded only for a recovery check and is released
afterward. The selected TTS model, device, precision and voice are unchanged.

Automatic recovery currently verifies English audio of at most 30 seconds. It
does not rewrite numbers into words to force a match. Unsupported or uncertain
recognition fails explicitly. Decoding has a 256-token cap and a 60-second stopping
budget. ASR agreement can still be wrong and is not proof of pronunciation,
speaker output or chapter continuity.

If every bounded retry still fails solely because word intervals collapse, the
same complete-speech check can permit **Passage audio · no word timing**. The
response has `timing: verified-passage`, an empty `timings` array, and a
`passageFallback` record bound to the exact source and unchanged WAV by SHA-256.
It invents neither word nor sentence boundaries: one generated passage may
contain several sentences. The reader holds the passage's starting source anchor
without word highlights, and actual PCM time controls audio seeking. Choosing an
interior source word requires fresh generation of that exact source suffix;
the saved full passage remains intact. The new suffix is a bounded session-only
overlay. Replay from the saved passage's start requires no inference.

Install/Load warmup can succeed in this verified-passage mode. State includes
`warmupTiming`, and the UI states when the warmup has no word timing. Each later
narration response is checked independently. Failed, incomplete or unavailable
verification cannot publish playable audio or make a failed warmup Ready. Ready
publication and job completion are atomic with respect to cancellation.

Progress identifies re-alignment attempts and the verifier stage. Failure keeps
the original source range, code and component. Successful output includes
`alignmentRecovery` with attempt records and, for recovered word timing, the exact
sample offset and verifier provenance. Passage verification is in
`passageFallback.verification`. The native synthesis identity includes this policy
and its transport validation, so updated code requires newly validated native
audio; old installed weights remain reusable. Browser synthesis identity is
unchanged.

## Model storage and resource use

Model files are stored under `~/Library/Application Support/Cadence/models` on
macOS, or `$XDG_DATA_HOME/cadence/models` on Linux (default:
`~/.local/share/cadence/models`). Set `CADENCE_MODEL_HOME` to use another directory.

The manager permits one model job and one resident TTS runtime. Switching models
stops the previous runtime before loading the selected one. Qwen additionally uses
a forced-alignment process. Compatible dependency environments, download caches,
aligner weights and the recovery verifier assets are shared under `.runtimes` in
the model store. The verifier is not another continuously resident model; recovery
nevertheless adds inference time and transient memory, which must be measured on
the target device.

**Unload** stops the selected model's processes and keeps its installation.
**Remove** deletes the selected model's files; shared environments and caches are
retained because other installed models may use them. Failed or canceled installs
retain reusable downloads but are not reported as ready. The manager does not
substitute another model, device, or precision to reduce resource use.

The current manager has no idle-unload policy or disk quota. Model memory needs and
inference speed depend on the selected model and device; continuous playback is
not guaranteed for fresh generation. See [current status](https://github.com/nbzy1995/omni-reader/blob/main/docs/testing.md)
for the reader's remaining performance work.

## Configuration

Set these variables before starting the companion:

| Variable                  | Default                                          | Purpose                                                                                            |
| ------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `CADENCE_PORT`            | `8765`                                           | Loopback HTTP port.                                                                                |
| `CADENCE_ALLOWED_ORIGINS` | localhost and `127.0.0.1` on ports 3000 and 5173 | Comma-separated exact reader origins; no wildcard.                                                 |
| `CADENCE_MODEL_HOME`      | Platform data directory                          | Managed installation storage.                                                                      |
| `CADENCE_PYTHON`          | Native interpreter discovery                     | Explicit bootstrap Python or already prepared external venv; architecture and version are checked. |
| `CADENCE_TORCH_THREADS`   | `4`                                              | Torch CPU thread setting.                                                                          |
| `CADENCE_KOKORO_DEVICE`   | `cpu`                                            | Explicit Kokoro device: `cpu`, `mps`, or `cuda:N`.                                                 |
| `CADENCE_QWEN_DEVICE`     | `cpu`                                            | Explicit Qwen device.                                                                              |
| `CADENCE_QWEN_DTYPE`      | `bfloat16`                                       | Explicit Qwen precision: `float32`, `bfloat16`, or `float16`.                                      |

For a hosted reader, add its exact HTTPS origin to `CADENCE_ALLOWED_ORIGINS` and
restart. Browser restrictions on reaching loopback from HTTPS vary; the native
companion is optional and browser models do not require it.

Model identities and revisions are defined in [model_catalog.py](model_catalog.py).
The associated package and snapshot provenance is recorded in
[model-provenance.json](model-provenance.json). Dependency requirements are pinned
at the direct-package level; this is not a fully hashed transitive Python lockfile.

## Verify

The lifecycle tests are included in the
[Git repository](https://github.com/nbzy1995/omni-reader), not in the companion
download. From the repository root, with the lightweight dependencies installed:

```sh
apps/companion/.venv/bin/python -B -m unittest discover -s apps/companion/tests -v
```

These tests exercise lifecycle transitions, isolation, cancellation, model identity,
HTTP validation, source-alignment rejection, subprocess diagnostics, bootstrap
selection, and resource ownership. Fake runtimes and signal fixtures are labelled
in the tests; they do not establish generated speech or playback performance.

### Real inference benchmark

From the repository root, use the same public source fixture as the browser checks:

```sh
apps/companion/.venv/bin/python apps/companion/benchmark.py \
  --runtime managed --model qwen3-0.6b --install \
  --passages apps/web/tests/fixtures/speech-integrity.json \
  --passage alice-ordinary-prose --repetitions 3 \
  --output .qa/qwen-pytorch
```

Stop another companion using that model store first, or pass a separate
`--model-home`. `--install` explicitly permits the production managed installation;
without it, missing/incompatible installations fail. The selected model, precision,
device, voice, and revisions stay explicit. Run all three prose passages by omitting
`--passage`; punctuation-only decorative text is excluded. `--output` must be new
so a second run cannot overwrite evidence. Do not commit generated speech or
private passages.

The output contains WAVs, exact source strings and hashes, word timestamps, PCM
peak/RMS/quiet spans, alignment coverage, per-chunk delivery times, and a report.
RTF is request generation/delivery seconds divided by generated audio seconds.
The first request, optional warmups, warm repetitions and sustained sequential
requests are reported separately. `--sustained-seconds 30` adds a bounded sustained
run after the warm repetitions; the report includes both weighted aggregate RTF
and the whole-loop RTF including alignment and evidence I/O.

`firstPcmDeliverySeconds` observes the first complete sample available to the
client. For HTTP it uses `read1`, not a fixed 960-byte read; response headers and
the first nonquiet-sample delivery are separate fields. Managed first PCM is the
complete response including alignment because that production transport is not
streaming. `firstAlignedPcmReadySeconds` requires returned PCM and valid exact-source
word timing. Optional external alignment currently operates on the completed
utterance; this is not incremental alignment or actual audible output.

Cold load to Ready includes the fresh warmup and aligner check; installation with
downloads is labelled separately. Snapshot hash verification reads model files
before load, so a new-process measurement is not a cold OS file-cache measurement.
Process-tree RSS is sampled every 250 ms, not a system-pressure measurement. HTTP
server memory is `null` unless a local `--server-pid` is supplied; client memory
is never substituted for it. Shared RSS can be counted more than once.

Actual first audible speech, first aligned audible speech, and playback underflows
remain `null`: use the reader and a loopback/audio-output capture for those checks.
Nonzero PCM and forced alignment alone do not prove every word was spoken. Known
token-limit truncation is rejected, but a successful raw PCM EOF cannot establish
source completion. Short passages cannot establish full-chapter continuity.

### Apple Silicon comparison arms

These are opt-in developer measurements. They do not change the app's selected
runtime or install an engine into the production companion. Run on the target
M1 Pro with 16 GiB; Linux execution and upstream M5 results cannot establish its
winner. Keep the browser ONNX dependency and model assets at the reviewed baseline.

| Arm                        | Explicit checkpoint and precision                                                                                  | Comparison limit                                                                        |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Browser Kokoro             | Manifest-pinned timestamped Kokoro ONNX Q8, Heart, 1×                                                              | Existing target-Mac baseline; Chrome startup/playback is separate from Node throughput. |
| `mlx-kokoro`               | `mlx-community/Kokoro-82M-bf16` / `a71e4d38b236d968966a2002c4c895dbd12b1c3c`, bf16, `af_heart`                     | Different precision from browser Q8.                                                    |
| Managed Qwen               | `Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice` / `85e237c12c027371202489a0ec509ded67b5e4b5`, configured dtype/device, Ryan | Existing production PyTorch path with separate forced alignment.                        |
| `mlx-qwen` / `sglang-qwen` | `mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16` / `6415d95f88be018ff9e46813119dc3bc12261328`, bf16, Ryan      | Both arms reuse this exact converted snapshot; it is not the original PyTorch artifact. |
| `kitten-pico`              | `KittenML/kitten-tts-2-pico` / `a5632deac7d92f6178db814d933eba746a97f2dc`, int8, Eleanor                           | Native ONNX comparison with the same graph/voice as the browser.                        |

Start with a short Qwen MLX probe when no native comparison runtime is prepared:
its core environment requires no Torch, Misaki or spaCy, and avoids a C++ source
build for the first measurement. An already-built pinned SGLang binary can be
tested immediately against the same snapshot. This ordering reduces setup work;
it is not a measured speed ranking. The independently reported production CPU
Qwen run took 141.138 seconds to load with timing-validated warmup and was cancelled
at 180.445 seconds without a fresh request WAV. See [Testing](../../docs/testing.md)
for the scope and retained Mac evidence.

Run the [measurement preflight](#bounded-m1-pro-comparison-runner) before preparing
dependencies or weights. The recipes below are prepared Mac replay instructions,
not a record of an executed MLX/SGLang installation or benchmark on that Mac.

#### Prepare the Qwen MLX environment once

Use a new isolated environment with the actual native CPython 3.12 selected by
bootstrap. Keep it separate from the companion's pinned PyTorch environments.
The reviewed MLX Audio [pyproject](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/pyproject.toml)
requires Python >=3.11 and newer Transformers/Hub versions than the production
companion. For both comparison arms use macOS 15 or later; 15.0 is the pinned
SGLang builder's default deployment target.

[mlx-core-requirements.lock](benchmarks/mlx-core-requirements.lock) is the core
dependency export of upstream
[`uv.lock`](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/uv.lock)
at `03b461e13f5569d18df085974dd1ac067b2897ff`, with no development extras or project
entry. It pins package versions and distribution hashes, including MLX/Metal
0.32.4, NumPy 2.3.5, Transformers 5.19.0, tokenizers 0.23.3 and Hub 2.2.0.
[mlx-build-requirements.lock](benchmarks/mlx-build-requirements.lock) pins
setuptools 84.2.1 and wheel 0.48.0 to published PyPI hashes.

From the isolated Omni Reader review checkout, replace the native Python path
below with the verified interpreter. Choose a new QA directory:

```sh
set -eu
OMNI_REPO="$PWD"
OMNI_QA="$PWD/.qa/native-speed"
OMNI_NATIVE_PYTHON=/absolute/path/to/native/python3.12
/usr/bin/arch -arm64 "$OMNI_NATIVE_PYTHON" -c \
  'import platform,sys; assert platform.machine()=="arm64" and sys.version_info[:2]==(3,12)'
test ! -e "$OMNI_QA/mlx-env"
mkdir -p "$OMNI_QA"
uv venv --python "$OMNI_NATIVE_PYTHON" --no-python-downloads "$OMNI_QA/mlx-env"
OMNI_MLX_PYTHON="$OMNI_QA/mlx-env/bin/python"
uv pip sync --python "$OMNI_MLX_PYTHON" --require-hashes \
  "$OMNI_REPO/apps/companion/benchmarks/mlx-core-requirements.lock" \
  "$OMNI_REPO/apps/companion/benchmarks/mlx-build-requirements.lock"
uv pip install --python "$OMNI_MLX_PYTHON" --no-deps --no-build-isolation \
  'git+https://github.com/Neywa-Labs/mlx-audio.git@03b461e13f5569d18df085974dd1ac067b2897ff'
uv pip check --python "$OMNI_MLX_PYTHON"
```

The Git installation preserves the exact VCS record checked by the benchmark;
an editable local `uv sync` installation does not supply that record. Disabling
build isolation uses the explicitly installed build tools. The benchmark checks
the core package versions and lock identity before importing MLX; it does not
repair or upgrade a mismatched environment.

To reproduce the core export, use a clean upstream checkout at the exact pin:

```sh
uv export --project /path/to/pinned/mlx-audio --offline --frozen --no-dev \
  --no-emit-project --no-annotate --no-header \
  --output-file "$OMNI_QA/mlx-core-reexport.lock"
```

The reviewed upstream lock SHA256 is
`a841a458304c741d90076a2876b7d3f2b354bfbb3b26c58903eee0283d556be2`;
the exported core lock SHA256 is
`f7bbad0c5b432525505b32b5d17aabc88d460f7a83f7561a07c35dc8a13d1b21`.
The build lock SHA256 is
`513b5e2c69ecfd8bd83ae2317cfaa5a3b823a8195352770091e374c2a23283eb`.
The offline export was verified locally; the Mac installation remains a separate
check. Astral documents the export flags in its
[CLI reference](https://docs.astral.sh/uv/reference/cli/#uv-export).

Point both arms at one existing pinned converted Qwen snapshot. If that snapshot
is missing, download it explicitly before timing; do not copy the production
PyTorch snapshot into this path or rename it to imply a conversion:

```sh
OMNI_QWEN_SNAPSHOT="$OMNI_QA/models/qwen-mlx-bf16"
"$OMNI_QA/mlx-env/bin/hf" download \
  mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16 \
  --revision 6415d95f88be018ff9e46813119dc3bc12261328 \
  --local-dir "$OMNI_QWEN_SNAPSHOT"
```

When the snapshot already exists elsewhere, set `OMNI_QWEN_SNAPSHOT` to that
directory and omit the download. The runner checks per-file local Hub revision
metadata and records hashes. It performs no conversion, download or fallback.

#### Prepare SGLang only if needed

Use a clean SGLang-Omni checkout at
`f1b67b297e08d879fd94cfb753bc95df3b677d95` and its previously built native
`qwen3_tts_server`. The primary
[platform guide](https://github.com/sgl-project/sglang-omni/blob/f1b67b297e08d879fd94cfb753bc95df3b677d95/docs/cookbook/qwen3_tts/platforms.md)
specifies the shared bf16 Qwen snapshot and a C++/MLX serving process without
Python, PyTorch or CUDA. Its
[builder](https://github.com/sgl-project/sglang-omni/blob/f1b67b297e08d879fd94cfb753bc95df3b677d95/sglang_omni_mlx/native/scripts/build_runtime.sh)
requires arm64, uv and isolated Python 3.12 build tools; it pins CMake 4.4.4,
Ninja 1.13.2, MLX C++ `fc344c986c4169d99f76b5d95ae6b4a58a359a63` and an ordered
repository patch set. This MLX build is distinct from the Python MLX 0.32.4 arm.

If no binary is prepared, build explicitly outside the timed comparison in a
normal native local session. The upstream script downloads its build dependencies;
it does not download the Qwen snapshot. Limiting build parallelism reduces build
pressure without changing the inference model:

```sh
git clone --filter=blob:none https://github.com/sgl-project/sglang-omni.git \
  "$OMNI_QA/sglang-src"
git -C "$OMNI_QA/sglang-src" checkout --detach \
  f1b67b297e08d879fd94cfb753bc95df3b677d95
CMAKE_BUILD_PARALLEL_LEVEL=2 MACOSX_DEPLOYMENT_TARGET=15.0 UV_PYTHON_DOWNLOADS=never \
  "$OMNI_QA/sglang-src/sglang_omni_mlx/native/scripts/build_runtime.sh" \
  "$OMNI_QA/sglang-runtime" > "$OMNI_QA/sglang-build.log" 2>&1
```

Keep the build log, actual native build-Python version, compiler/SDK, deployment
target, source/patch identities, and hashes of the executable and its MLX libraries.
The runner checks the clean source pin and records the executable hash; those
checks alone do not prove the binary's build provenance. The runner starts and
stops its own server on an unused loopback port; do not start an extra server for
the staged comparison.

#### Separate Kokoro and Kitten comparisons

`mlx-kokoro` uses the exact bf16 row above and the same locked core runtime. Its
English frontend is an additional explicit setup, not part of the Qwen lock.
Before model load the benchmark requires `misaki==0.9.4`, `spacy==3.8.7`,
`en-core-web-sm==3.8.0`, `espeakng-loader==0.2.4`, `phonemizer-fork==3.3.2`,
a working eSpeak fallback, and `voices/af_heart.safetensors` in the pinned snapshot.
Missing prerequisites fail before generation. Misaki's released English frontend
can otherwise call spaCy's downloader on first use; Hub offline flags do not
control that operation. The pinned
[MLX pipeline](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/mlx_audio/tts/models/kokoro/pipeline.py)
also warns and continues without eSpeak when fallback initialization fails; the
benchmark rejects that condition instead of silently dropping unknown words.
Prepare and record the complete frontend dependency closure separately before
starting this arm. No target-Mac frontend installation is claimed here.

For `kitten-pico`, prepare `kittenml` from
`5802f6b956844919ecf210f4e55f4750a6ad7c6f` in its own native environment, with
the complete pinned Pico snapshot and English frontend. The primary
[Kitten documentation](https://github.com/KittenML/KittenTTS/blob/5802f6b956844919ecf210f4e55f4750a6ad7c6f/docs/kitten-tts-2-tiny.md)
distinguishes native ONNX CPU int8 from its PyTorch float32 backend. The benchmark
checks the graph SHA256
`1968e082b71154a1e0e64ebea01d659b75683729b23869d021e183364dcd338a`
and selected voice bytes against the browser manifest. Kitten 0.8, 1.7B MLX and
int4 are different comparison choices; no validated MLX conversion of this exact
Pico artifact is supplied.

### Bounded M1 Pro comparison runner

`benchmark_mac.py` requires an actual arm64 M1 Pro with 16 GiB by default.
`--allow-other-apple-silicon` explicitly labels another device and cannot close
the target-Mac gate. Use a normal supported local session that permits process,
pressure and swap observation. Check these capabilities without reading model
files or launching inference:

```sh
/usr/bin/arch -arm64 /path/to/native/python3.12 apps/companion/benchmark_mac.py \
  --arm mlx-qwen --preflight-only --output .qa/mac-native-preflight-01
```

Preflight reports hardware identity separately from measurement readiness. It
exits 0 only when both pass; `completed` and `inferenceStartAttempted` remain false.
Filtered `system_profiler` chip/memory fields and corroborated `memory_pressure -Q`
total bytes may establish hardware identity when those sysctls are denied. They
do not replace pressure-level, swap, process/RSS or owned-cleanup observation.
Missing measurements are unavailable, never zero. A restricted-session failure
requires running the companion and benchmark in a normal supported local session
and repeating preflight; process guards remain enabled.

The default stage is **probe**, not a public-passage sweep. Each stage is a
separate invocation and output directory. The defaults are:

| Stage       | Requests                                                                          | Total / load / request / first-PCM limits | Audio limit per request / token cap |
| ----------- | --------------------------------------------------------------------------------- | ----------------------------------------- | ----------------------------------- |
| `probe`     | Fresh `Ready to read.` once after load and once warm; 2 requests                  | 90 / 45 / 30 / 10 s                       | 8 s / 128                           |
| `short`     | First public request plus one warm sweep of the three public fixtures; 4 requests | 180 / 60 / 45 / 10 s                      | 20 s / 256                          |
| `sustained` | Short schedule plus 30 s of sequential public requests; at most 40 requests       | 240 / 60 / 45 / 10 s                      | 20 s / 256                          |

These are watchdog limits, not accepted startup/performance results. A token or
audio budget does not authorize truncating a passage into a successful sample.
All stages also stop at 8 GiB sampled owned-process RSS, 256 MiB growth in system
swap, or warning/critical pressure. RSS is sampled rather than capped by the OS;
short peaks may be missed, shared pages can be counted twice, and system pressure
can originate in other apps. Lost or stale observation stops the run. Only the
runner's owned groups are signalled, and `completed` requires verified cleanup.

With the prepared environment and shared snapshot, run only the first probe:

```sh
"$OMNI_MLX_PYTHON" apps/companion/benchmark_mac.py \
  --arm mlx-qwen --stage probe --model-path "$OMNI_QWEN_SNAPSHOT" \
  --runtime-python "$OMNI_MLX_PYTHON" \
  --streaming-interval 2 --seed 0 --output "$OMNI_QA/mlx-qwen-probe-01"
```

Inspect the report, WAVs, signal diagnostics and cleanup result before requesting
the next stage. A completed PCM probe permits more measurement; it does not prove
that every source word was spoken. The next stages require the immediately
preceding report for the same arm, snapshot, runtime, settings, hardware and
benchmark source, with unchanged retained WAV/report hashes:

```sh
"$OMNI_MLX_PYTHON" apps/companion/benchmark_mac.py \
  --arm mlx-qwen --stage short --model-path "$OMNI_QWEN_SNAPSHOT" \
  --runtime-python "$OMNI_MLX_PYTHON" --streaming-interval 2 --seed 0 \
  --previous-report "$OMNI_QA/mlx-qwen-probe-01/runner-report.json" \
  --output "$OMNI_QA/mlx-qwen-short-01"

"$OMNI_MLX_PYTHON" apps/companion/benchmark_mac.py \
  --arm mlx-qwen --stage sustained --model-path "$OMNI_QWEN_SNAPSHOT" \
  --runtime-python "$OMNI_MLX_PYTHON" --streaming-interval 2 --seed 0 \
  --previous-report "$OMNI_QA/mlx-qwen-short-01/runner-report.json" \
  --output "$OMNI_QA/mlx-qwen-sustained-01"
```

Each invocation launches a new model process. Cold process load and its first
request are separate from subsequent warmed requests within that invocation;
warm requests always generate fresh audio. Snapshot verification reads model
files before load, so no cold OS file-cache result is implied. The original
longer sweep is available only through explicit `--stage legacy` (600 s default
wall budget); it does not substitute for the staged reports.

For native SGLang, reuse the same checkpoint, Ryan and bf16. Supply the prepared
source and binary; the selected lightweight Python runs the measurement client:

```sh
/usr/bin/arch -arm64 "$OMNI_NATIVE_PYTHON" apps/companion/benchmark_mac.py \
  --arm sglang-qwen --stage probe --model-path "$OMNI_QWEN_SNAPSHOT" \
  --runtime-python "$OMNI_NATIVE_PYTHON" \
  --runtime-source "$OMNI_QA/sglang-src" \
  --server-bin "$OMNI_QA/sglang-runtime/bin/qwen3_tts_server" \
  --port 18080 --initial-codec-chunk-frames 5 --seed 0 \
  --output "$OMNI_QA/sglang-qwen-probe-01"
```

For its short and sustained stages, keep these arguments, change `--stage` and
`--output`, and pass that same arm's immediately preceding `runner-report.json`
through `--previous-report`. The runner refuses an occupied port and does not
adopt or measure an already-running service. It records launch-to-healthy
separately from first PCM. SGLang's default first chunk is five codec frames and
subsequent chunks are 25; MLX records its explicit streaming interval. Changing
chunk settings starts a separately named experiment and a new probe.

### Interpret native timing and source evidence

The [MLX Qwen implementation](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/mlx_audio/tts/models/qwen3_tts/qwen3_tts.py)
streams evaluated PCM; its
[Kokoro implementation](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/mlx_audio/tts/models/kokoro/kokoro.py)
yields pipeline segments. First PCM is recorded after array materialization.
The harness computes processing/delivery seconds divided by audio seconds;
upstream Qwen's own `real_time_factor` uses the inverse convention.

SGLang's [speech transport](https://github.com/sgl-project/sglang-omni/blob/f1b67b297e08d879fd94cfb753bc95df3b677d95/sglang_omni_mlx/native/src/common/speech_service.cpp)
can send headers before any PCM, and post-header errors can terminate a stream.
Retain `server.log`: a normal PCM EOF does not independently exclude omissions or
truncation. HTTP first PCM includes transport. Remote GPU serving is a separate
measurement and cannot be substituted for local M1 Pro inference or playback.

Neither native TTS arm supplies Omni Reader's exact-source word-offset protocol.
`firstPcmDeliverySeconds`, first nonquiet signal, completed audio and
`firstAlignedPcmReadySeconds` are separate measurements. The optional
`--align-endpoint` measures completed-utterance alignment after synthesis; that
aligner's process memory is outside the owned benchmark budget and must be
recorded separately. Actual first audible speech, first aligned audible speech
and playback underflows remain `null` until reader/output capture exists.

The pinned MLX [forced-aligner implementation](https://github.com/Neywa-Labs/mlx-audio/blob/03b461e13f5569d18df085974dd1ac067b2897ff/mlx_audio/stt/models/qwen3_asr/qwen3_forced_aligner.py)
repairs timestamp anomalies using neighboring values and linear interpolation
before returning its public result. That output has not been adopted as a
validated alternate aligner. Keep strict original-source validation, retained-PCM
controls, omission rejection and the existing explicitly labeled verified-passage
contract. No fabricated word intervals or native-engine winner are established by
a completed signal-only benchmark stage.
