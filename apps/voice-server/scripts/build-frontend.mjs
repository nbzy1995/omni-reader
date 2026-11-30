/** Build the shared pronunciation code. This does not download model weights. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const web = path.resolve(root, '../web');
const generated = path.join(root, 'generated');
await fs.mkdir(generated, { recursive: true });

await build({
  stdin: {
    contents: [
      "export { preparePhonemes, timingsFromDurations } from './lib/reader/browser-phonemes.ts';",
      "export { decoderDurationFrames } from './lib/reader/browser-durations.ts';",
    ].join('\n'),
    resolveDir: web,
    sourcefile: 'voice-server-frontend-entry.ts',
    loader: 'ts',
  },
  outfile: path.join(generated, 'frontend.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['phonemizer'],
  legalComments: 'inline',
});

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sources = [
  'lib/reader/browser-phonemes.ts',
  'lib/reader/browser-durations.ts',
  'lib/reader/vendor/kokoro-phonemize.js',
];
const sourceHashes = {};
for (const source of sources) {
  sourceHashes[`apps/web/${source}`] = hash(await fs.readFile(path.join(web, source)));
}
await fs.writeFile(
  path.join(generated, 'source-manifest.json'),
  JSON.stringify(
    {
      sources: sourceHashes,
      generated: hash(await fs.readFile(path.join(generated, 'frontend.mjs'))),
    },
    null,
    2,
  ) + '\n',
);
