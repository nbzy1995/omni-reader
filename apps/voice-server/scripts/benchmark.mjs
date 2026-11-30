/** Fresh public-domain input, native ONNX CPU; no recording is served by the app. */
import fs from 'node:fs/promises';
import os from 'node:os';
import { createVoiceEngine } from '../engine.mjs';

const source =
  'Alice was beginning to get very tired of sitting by her sister on the bank, and of having nothing to do: once or twice she had peeped into the book her sister was reading, but it had no pictures or conversations in it, and what is the use of a book, thought Alice, without pictures or conversations?';
const outputPath = process.argv[2];
const threads = Number(process.env.CADENCE_BENCH_THREADS || 1);
const counts = (process.env.CADENCE_BENCH_WORDS || '12,12,30,30').split(',').map(Number);
if (counts.some((value) => !Number.isInteger(value) || value < 1 || value > 60))
  throw new Error('Benchmark word counts must be between 1 and 60.');
const sequential = process.env.CADENCE_BENCH_SEQUENTIAL === '1';
const engine = createVoiceEngine({ threads });
const memory = () => ({
  rssBytes: process.memoryUsage().rss,
  maxRssBytes: process.resourceUsage().maxRSS * 1024,
});
const report = {
  at: new Date().toISOString(),
  runtime: 'onnxruntime-node 1.31.1 CPU',
  node: process.version,
  os: `${os.platform()} ${os.arch()}`,
  cpu: os.cpus()[0]?.model,
  threads,
  note: 'Local native CPU measurement; excludes network and infrastructure startup. Public-domain Alice input only. One model session; no request overlap.',
  source: 'https://www.gutenberg.org/ebooks/11',
  sequential,
  before: memory(),
  samples: [],
};
try {
  let cursor = 0;
  for (const count of counts) {
    const selectedWords = source.split(/\s+/u).slice(cursor, cursor + count);
    if (selectedWords.length !== count)
      throw new Error('The public benchmark passage is too short for the requested sequence.');
    const text = selectedWords.join(' ');
    if (sequential) cursor += count;
    const result = await engine.generate({ text, model: 'kokoro', voice: 'af_heart' });
    const sample = {
      words: count,
      sourceWordStart: sequential ? cursor - count : 0,
      cold: report.samples.length === 0,
      ...result.metrics,
      audioSeconds: result.duration,
      timings: result.timings.length,
      rtf: result.metrics.totalSeconds / result.duration,
      responseBytes: Buffer.byteLength(JSON.stringify(result)),
      memory: memory(),
    };
    report.samples.push(sample);
    console.log(JSON.stringify(sample));
    if (outputPath) await fs.writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
  }
} catch (error) {
  report.error = error instanceof Error ? error.stack : String(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await engine.release();
  report.afterRelease = memory();
  if (outputPath) await fs.writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
}
