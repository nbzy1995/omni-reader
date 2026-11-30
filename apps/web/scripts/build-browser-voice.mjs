import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
await mkdir(resolve(root, 'public/models'), { recursive: true });
await cp(resolve(root, 'assets/models'), resolve(root, 'public/models'), { recursive: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: ['lib/reader/browser-voice.worker.ts'],
  outfile: resolve(root, 'public/voice-runtime/cadence-voice-worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'linked',
  logLevel: 'warning',
  write: false,
});
async function writeChanged(path, bytes) {
  let previous;
  try {
    previous = await readFile(path);
  } catch {}
  if (previous && Buffer.from(bytes).equals(previous)) return;
  await writeFile(path, bytes);
}
await mkdir(resolve(root, 'public/voice-runtime'), { recursive: true });
for (const output of result.outputFiles) await writeChanged(output.path, output.contents);
for (const name of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  const runtimeDirectory = dirname(require.resolve('onnxruntime-web/wasm'));
  await writeChanged(
    resolve(root, 'public/voice-runtime', name),
    await readFile(resolve(runtimeDirectory, name)),
  );
}
await writeChanged(
  resolve(root, 'public/pdf.worker.min.mjs'),
  await readFile(require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')),
);
const manifestPath = resolve(root, 'public/models/kokoro/manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const code = result.outputFiles.find((output) => output.path.endsWith('cadence-voice-worker.js'));
manifest.runtime = {
  url: '/voice-runtime/cadence-voice-worker.js',
  sha256: createHash('sha256').update(code.contents).digest('hex'),
};
await writeChanged(manifestPath, Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
