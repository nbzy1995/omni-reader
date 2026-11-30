/** Build-time only: download fixed public model files at a pinned revision.
 * Every byte length and SHA-256 is checked. No request can choose a URL.
 * The running service performs no model download or outbound HTTP call.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'assets');
const base =
  'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped/resolve/dd4401a9add81ac692d20e240d22ec9dda82cc29/';
const hash = (data) => createHash('sha256').update(data).digest('hex');
const valid = (data, asset) => data.length === asset.bytes && hash(data) === asset.sha256;

export async function ensureAssets() {
  const manifest = JSON.parse(await fs.readFile(path.join(assets, 'manifest.json'), 'utf8'));
  async function exists(asset) {
    if (!asset || path.basename(asset.file) !== asset.file)
      throw new Error('Invalid pinned asset name.');
    try {
      return valid(await fs.readFile(path.join(assets, asset.file)), asset);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  async function download(remote, asset) {
    const response = await fetch(base + remote, { signal: AbortSignal.timeout(240_000) });
    if (!response.ok || !response.body)
      throw new Error(`Public model download failed (${response.status}): ${remote}`);
    const reader = response.body.getReader();
    const parts = [];
    let length = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        length += item.value.length;
        if (length > asset.bytes) {
          await reader.cancel();
          throw new Error(`Public model length mismatch: ${remote}`);
        }
        parts.push(item.value);
      }
    } finally {
      reader.releaseLock();
    }
    const data = Buffer.concat(parts);
    if (!valid(data, asset)) throw new Error(`Public model integrity mismatch: ${remote}`);
    return data;
  }
  const partsValid = await Promise.all(manifest.model.parts.map(exists));
  if (!partsValid.every(Boolean)) {
    const data = await download('onnx/model_quantized.onnx', manifest.model);
    let offset = 0;
    for (const part of manifest.model.parts) {
      const bytes = data.subarray(offset, offset + part.bytes);
      offset += part.bytes;
      if (!valid(bytes, part)) throw new Error(`Pinned shard integrity mismatch: ${part.file}`);
      await fs.writeFile(path.join(assets, part.file), bytes);
    }
    if (offset !== data.length) throw new Error('Pinned shard lengths do not match the model.');
  }
  for (const [id, asset] of Object.entries(manifest.voices)) {
    if (!/^[ab][fm]_[a-z]+$/u.test(id)) throw new Error('Invalid bundled voice ID.');
    if (!(await exists(asset)))
      await fs.writeFile(path.join(assets, asset.file), await download(`voices/${id}.bin`, asset));
  }
  if (!(await exists(manifest.tokenizer)))
    await fs.writeFile(
      path.join(assets, manifest.tokenizer.file),
      await download('tokenizer.json', manifest.tokenizer),
    );
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await ensureAssets();
  console.log('Pinned public speech model assets verified.');
}
