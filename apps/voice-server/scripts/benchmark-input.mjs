/** Optional paired local benchmark; reads user-approved text without logging it.
 * Pass an input JSON containing {text}, and an output metrics path outside repo.
 * No text/audio is saved by this script and no outbound request is made.
 */
import fs from 'node:fs/promises';
import { createVoiceEngine } from '../engine.mjs';

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) throw new Error('Provide input JSON and output metrics paths.');
const { text } = JSON.parse(await fs.readFile(inputPath, 'utf8'));
if (typeof text !== 'string' || text.length > 1200)
  throw new Error('Input must contain one bounded source passage.');
const words = [...text.matchAll(/\S+/gu)];
if (words.length < 3) throw new Error('At least three source words are required.');
const prefix = text.slice(words[0].index, words[2].index + words[2][0].length);
const engine = createVoiceEngine({ threads: 1 });
const report = {
  at: new Date().toISOString(),
  runtime: 'onnxruntime-node 1.31.1 CPU',
  threads: 1,
  model: 'Kokoro Q8',
  note: 'The first three input words warm the same model session before the full passage. Input text/audio are not recorded here.',
  samples: [],
};
try {
  for (const [label, passage] of [
    ['three-word warmup', prefix],
    ['paired full passage', text],
  ]) {
    const result = await engine.generate({ text: passage, model: 'kokoro', voice: 'af_heart' });
    const sample = {
      label,
      words: [...passage.matchAll(/\S+/gu)].length,
      sourceChars: passage.length,
      ...result.metrics,
      audioSeconds: result.duration,
      timings: result.timings.length,
      rtf: result.metrics.totalSeconds / result.duration,
      rssBytes: process.memoryUsage().rss,
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
    };
    report.samples.push(sample);
    console.log(JSON.stringify(sample));
  }
} finally {
  await engine.release();
  await fs.writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
}
