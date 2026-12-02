#!/usr/bin/env node
/** Run the real browser worker's WASM graph under Node. This is NOT a browser playback benchmark. */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { inspectPcm, assertPcmSpeech } from '../lib/reader/audio-integrity.ts';

const web = fileURLToPath(new URL('../', import.meta.url));
const repository = resolve(web, '../..');
const { values } = parseArgs({
  options: {
    'source-root': { type: 'string', default: repository },
    'assets-root': { type: 'string', default: resolve(web, 'public') },
    out: { type: 'string' },
    model: { type: 'string', default: 'kokoro-q8' },
    repeat: { type: 'string', default: '2' },
  },
});
if (!values.out) throw new Error('Pass --out with an evidence directory outside the repository.');
if (!['kokoro-q8', 'kokoro-q8f16'].includes(values.model))
  throw new Error('This harness supports only the explicitly selected Kokoro precision.');
const repeats = Number(values.repeat);
if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 10)
  throw new Error('--repeat must be between 1 and 10.');
const sourceRoot = resolve(values['source-root']);
const assetsRoot = resolve(values['assets-root']);
const output = resolve(values.out);
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // Never overwrite a prior independent QA run.
const manifest = JSON.parse(
  await readFile(resolve(sourceRoot, 'apps/web/assets/models/kokoro/manifest.json')),
);
const model = manifest.models[values.model];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function verified(asset) {
  const bytes = await readFile(resolve(assetsRoot, asset.url.replace(/^\//, '')));
  if (bytes.length !== asset.bytes || hash(bytes) !== asset.sha256)
    throw new Error(`Pinned asset verification failed: ${asset.url}`);
  return bytes;
}
const graph = Buffer.concat(await Promise.all(model.parts.map(verified)));
if (graph.length !== model.bytes || hash(graph) !== model.sha256)
  throw new Error('Full graph integrity check failed.');
const voice = await verified(manifest.voices.af_heart);
const tokenizer = JSON.parse((await verified(manifest.tokenizer)).toString('utf8'));
const arrayBuffer = (bytes) =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
const require = createRequire(resolve(sourceRoot, 'apps/web/package.json'));
const runtimeFile = require.resolve('onnxruntime-web/wasm');
const runtimeBase = pathToFileURL(dirname(runtimeFile) + '/').href;
const packageJson = JSON.parse(await readFile(resolve(sourceRoot, 'apps/web/package.json')));
const installedRuntime = await import(pathToFileURL(runtimeFile).href);
const runtimeVersion = installedRuntime.env.versions.web;
if (runtimeVersion !== packageJson.dependencies['onnxruntime-web'])
  throw new Error(
    `Installed ONNX Runtime Web ${runtimeVersion} differs from the requested baseline ${packageJson.dependencies['onnxruntime-web']}.`,
  );
const passages = JSON.parse(
  await readFile(resolve(web, 'tests/fixtures/speech-integrity.json')),
).passages.filter((passage) => /[\p{L}\p{N}]/u.test(passage.text));
const report = {
  scope:
    'Node-hosted real ONNX Runtime Web/WASM worker inference; no browser, AudioContext, speaker, or Apple Silicon playback measurement.',
  commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim(),
  sourceDirty: Boolean(
    execFileSync('git', ['status', '--porcelain'], { cwd: sourceRoot, encoding: 'utf8' }).trim(),
  ),
  sourceWorktreeStatus: execFileSync('git', ['status', '--porcelain'], {
    cwd: sourceRoot,
    encoding: 'utf8',
  }),
  trackedSourceDiff: execFileSync('git', ['diff', '--name-only', 'HEAD'], {
    cwd: sourceRoot,
    encoding: 'utf8',
  }),
  platform: process.platform,
  architecture: process.arch,
  node: process.version,
  model: values.model,
  repository: manifest.repository,
  revision: manifest.revision,
  modelSha256: model.sha256,
  voice: 'af_heart',
  speed: 1,
  threads: 1,
  runtime: 'onnxruntime-web/wasm',
  runtimeVersion,
  runtimeWasmSha256: hash(
    await readFile(resolve(dirname(runtimeFile), 'ort-wasm-simd-threaded.wasm')),
  ),
  downloadIncluded: false,
  generatedAudioCache: false,
  results: [],
  underflows: null,
  warmTimeToAudible: null,
};
let nextId = 0;
const requests = new Map();
globalThis.postMessage = (message) => {
  const request = requests.get(message.id);
  if (!request) return;
  requests.delete(message.id);
  clearTimeout(request.timer);
  if (message.ok) request.resolve(message);
  else request.reject(new Error(message.error));
};
await import(
  pathToFileURL(resolve(sourceRoot, 'apps/web/lib/reader/browser-voice.worker.ts')).href
);
function send(data) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      requests.delete(id);
      reject(new Error('Worker request exceeded 180 seconds.'));
    }, 180000);
    requests.set(id, { resolve, reject, timer });
    globalThis.onmessage({ data: { ...data, id } });
  });
}
function wav(pcm, sampleRate) {
  const bytes = Buffer.alloc(44 + pcm.length * 2);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(pcm.length * 2, 40);
  pcm.forEach((value, index) =>
    bytes.writeInt16LE(
      Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767)),
      44 + index * 2,
    ),
  );
  return bytes;
}
async function save() {
  report.processMemory = { ...process.memoryUsage(), maxRSSKiB: process.resourceUsage().maxRSS };
  await writeFile(resolve(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
try {
  const loadStart = performance.now();
  await send({
    type: 'load',
    model: arrayBuffer(graph),
    voice: arrayBuffer(voice),
    voiceId: 'af_heart',
    vocab: tokenizer.model.vocab,
    runtimeBase,
    prime: false,
  });
  report.coldSessionLoadMs = performance.now() - loadStart;
  console.log(JSON.stringify({ event: 'loaded', milliseconds: report.coldSessionLoadMs }));
  await save();
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const passage of passages) {
      const started = performance.now();
      const entry = {
        passage: passage.id,
        repeat,
        sourceText: passage.text,
        sourceSha256: hash(passage.text),
      };
      try {
        const result = await send({ type: 'generate', text: passage.text });
        entry.responseMs = performance.now() - started;
        entry.audioSeconds = result.duration;
        entry.responseRTF = entry.responseMs / (1000 * result.duration);
        entry.sampleRate = result.sampleRate;
        entry.timings = result.timings;
        entry.pcm = inspectPcm(
          {
            frames: result.pcm.length,
            channels: 1,
            sampleRate: result.sampleRate,
            sample: (frame) => result.pcm[frame],
          },
          passage.text,
          result.timings,
        );
        const bytes = wav(result.pcm, result.sampleRate);
        entry.wav = `${passage.id}-${repeat}.wav`;
        entry.wavSha256 = hash(bytes);
        await writeFile(resolve(output, entry.wav), bytes);
        assertPcmSpeech(entry.pcm, passage.text);
        entry.signalValidation = 'passed; semantic/auditory accuracy not assessed';
      } catch (error) {
        entry.failureElapsedMs = performance.now() - started;
        entry.error = error instanceof Error ? error.message : String(error);
      }
      report.results.push(entry);
      await save();
      console.log(
        JSON.stringify({
          event: 'passage',
          ...entry,
          sourceText: undefined,
          timings: undefined,
          pcm: undefined,
        }),
      );
    }
  }
  // Replay the unchanged frontend separately, after all measured inference.
  // These are derived model inputs, not a trace captured inside a live browser worker.
  const { preparePhonemes } = await import(
    pathToFileURL(resolve(sourceRoot, 'apps/web/lib/reader/browser-phonemes.ts')).href
  );
  const reverseVocab = Object.fromEntries(
    Object.entries(tokenizer.model.vocab).map(([phone, id]) => [id, phone]),
  );
  const frontendReplay = [];
  for (const passage of passages) {
    const { ids, groups } = await preparePhonemes(passage.text, 'a', tokenizer.model.vocab);
    frontendReplay.push({
      passage: passage.id,
      sourceText: passage.text,
      inputIds: Array.from(ids, Number),
      groups,
      phonemeText: Array.from(ids)
        .slice(1, -1)
        .map((id) => reverseVocab[Number(id)])
        .join(''),
    });
  }
  await writeFile(
    resolve(output, 'frontend-replay.json'),
    JSON.stringify(
      {
        scope: 'Derived replay of the same frontend; not a recorded live-worker input trace.',
        frontendReplay,
      },
      null,
      2,
    ) + '\n',
  );
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  await save();
  throw error;
}
if (report.results.some((entry) => entry.error)) process.exitCode = 1;
