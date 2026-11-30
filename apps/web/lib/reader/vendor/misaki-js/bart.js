// Neural G2P for out-of-vocabulary words: the BART models PeterReid/graphemes_to_phonemes_en_{us,gb} (Apache-2.0)
// that misaki uses instead of eSpeak (FallbackNetwork in misaki/en.py). The model is tiny (one encoder and one
// decoder layer, d_model 128, ~752k weights), so the forward pass is plain JS without ONNX Runtime: greedy search
// with a decoder key cache, like generate() in transformers. Difference: the output is not cut at 20 tokens (misaki
// truncates long words); the limit is the model's position count.

const BOS = 1;
const EOS = 2;

/**
 * Weights from scripts/export_bart.py: manifest {config, tensors: {name: {offset, shape}}} and a Float32Array.
 * @param {{config: object, tensors: Record<string, {offset: number, shape: number[]}>}} manifest
 * @param {Float32Array} data
 * @param {{maxLength?: number}} [options] — output length including the start token
 */
export function createBart(manifest, data, { maxLength } = {}) {
  const { config } = manifest;
  const t = (name) => {
    const x = manifest.tensors[name];
    if (!x) throw new Error(`bart: no tensor ${name}`);
    return data.subarray(x.offset, x.offset + x.shape.reduce((a, b) => a * b, 1));
  };
  const D = config.d_model;
  const eps = 1e-5;
  const graphemeToToken = new Map();
  [...config.grapheme_chars].forEach((g, i) => graphemeToToken.set(g, i));
  const phonemeChars = [...config.phoneme_chars];
  const shared = t('model.shared.weight');
  const logitsBias = manifest.tensors.final_logits_bias ? t('final_logits_bias') : null;
  const vocab = shared.length / D;
  const positions = t('model.decoder.embed_positions.weight').length / D - 2;
  const limit = Math.min(maxLength ?? positions, positions);

  // x: [n, inDim] · W: [outDim, inDim] (as nn.Linear) + b
  function linear(x, n, W, b, inDim, outDim) {
    const y = new Float32Array(n * outDim);
    for (let i = 0; i < n; i++) {
      const xo = i * inDim;
      for (let o = 0; o < outDim; o++) {
        const wo = o * inDim;
        let s = b ? b[o] : 0;
        for (let k = 0; k < inDim; k++) s += x[xo + k] * W[wo + k];
        y[i * outDim + o] = s;
      }
    }
    return y;
  }

  function layerNorm(x, n, prefix) {
    const g = t(`${prefix}.weight`);
    const b = t(`${prefix}.bias`);
    const y = new Float32Array(x.length);
    for (let i = 0; i < n; i++) {
      let mean = 0;
      for (let k = 0; k < D; k++) mean += x[i * D + k];
      mean /= D;
      let v = 0;
      for (let k = 0; k < D; k++) v += (x[i * D + k] - mean) ** 2;
      const inv = 1 / Math.sqrt(v / D + eps);
      for (let k = 0; k < D; k++) y[i * D + k] = (x[i * D + k] - mean) * inv * g[k] + b[k];
    }
    return y;
  }

  // erf by Taylor series and a continued fraction, ~1e-15 accurate as in torch (exact gelu, not the tanh form)
  function erf(x) {
    const ax = Math.abs(x);
    if (ax > 6) return Math.sign(x);
    let r;
    if (ax < 2.5) {
      let term = ax;
      let sum = ax;
      for (let n = 1; n < 100; n++) {
        term *= -ax * ax / n;
        const a = term / (2 * n + 1);
        sum += a;
        if (Math.abs(a) < 1e-17) break;
      }
      r = (2 / Math.sqrt(Math.PI)) * sum;
    } else {
      let f = 0;
      for (let n = 60; n >= 1; n--) f = (n / 2) / (ax + f);
      r = 1 - Math.exp(-ax * ax) / Math.sqrt(Math.PI) / (ax + f);
    }
    return x < 0 ? -r : r;
  }
  const gelu = (v) => 0.5 * v * (1 + erf(v / Math.SQRT2));
  const add = (a, b) => a.map((x, i) => x + b[i]);

  const proj = (p, name, x, n) => linear(x, n, t(`${p}.${name}.weight`), t(`${p}.${name}.bias`), D, D);

  // q: [nq, D], k/v: [nkv, D]; causal: query i sees keys 0..offset+i
  function attend(p, heads, q, nq, k, v, nkv, causalOffset = null) {
    const hd = D / heads;
    const scale = hd ** -0.5;
    const out = new Float32Array(nq * D);
    const w = new Float64Array(nkv);
    for (let h = 0; h < heads; h++) {
      for (let i = 0; i < nq; i++) {
        const last = causalOffset == null ? nkv - 1 : causalOffset + i;
        let max = -Infinity;
        for (let j = 0; j <= last; j++) {
          let s = 0;
          for (let c = 0; c < hd; c++) s += q[i * D + h * hd + c] * scale * k[j * D + h * hd + c];
          w[j] = s;
          if (s > max) max = s;
        }
        let sum = 0;
        for (let j = 0; j <= last; j++) sum += (w[j] = Math.exp(w[j] - max));
        for (let c = 0; c < hd; c++) {
          let s = 0;
          for (let j = 0; j <= last; j++) s += w[j] * v[j * D + h * hd + c];
          out[i * D + h * hd + c] = s / sum;
        }
      }
    }
    return proj(p, 'out_proj', out, nq);
  }

  function ffn(p, x, n, ffDim) {
    const h = linear(x, n, t(`${p}.fc1.weight`), t(`${p}.fc1.bias`), D, ffDim).map(gelu);
    return linear(h, n, t(`${p}.fc2.weight`), t(`${p}.fc2.bias`), ffDim, D);
  }

  function embed(ids, part, offset = 0) {
    const pos = t(`model.${part}.embed_positions.weight`);
    const x = new Float32Array(ids.length * D);
    ids.forEach((id, i) => {
      for (let k = 0; k < D; k++) x[i * D + k] = shared[id * D + k] + pos[(offset + i + 2) * D + k];
    });
    return layerNorm(x, ids.length, `model.${part}.layernorm_embedding`);
  }

  function encode(ids) {
    const n = ids.length;
    const H = config.encoder_attention_heads;
    let h = embed(ids, 'encoder');
    for (let l = 0; l < config.encoder_layers; l++) {
      const p = `model.encoder.layers.${l}`;
      const a = `${p}.self_attn`;
      h = layerNorm(add(h, attend(a, H, proj(a, 'q_proj', h, n), n, proj(a, 'k_proj', h, n), proj(a, 'v_proj', h, n), n)), n, `${p}.self_attn_layer_norm`);
      h = layerNorm(add(h, ffn(p, h, n, config.encoder_ffn_dim)), n, `${p}.final_layer_norm`);
    }
    return h;
  }

  /** Decoder state: self-attention keys/values grow; cross-attention ones are computed once. */
  function decoder(enc, nEnc) {
    const H = config.decoder_attention_heads;
    const layers = [];
    for (let l = 0; l < config.decoder_layers; l++) {
      const c = `model.decoder.layers.${l}.encoder_attn`;
      layers.push({ k: new Float32Array(limit * D), v: new Float32Array(limit * D), ck: proj(c, 'k_proj', enc, nEnc), cv: proj(c, 'v_proj', enc, nEnc) });
    }
    let n = 0;
    return function step(id) {
      let h = embed([id], 'decoder', n);
      layers.forEach((L, l) => {
        const p = `model.decoder.layers.${l}`;
        const a = `${p}.self_attn`;
        L.k.set(proj(a, 'k_proj', h, 1), n * D);
        L.v.set(proj(a, 'v_proj', h, 1), n * D);
        h = layerNorm(add(h, attend(a, H, proj(a, 'q_proj', h, 1), 1, L.k, L.v, n + 1, n)), 1, `${p}.self_attn_layer_norm`);
        const c = `${p}.encoder_attn`;
        h = layerNorm(add(h, attend(c, H, proj(c, 'q_proj', h, 1), 1, L.ck, L.cv, nEnc)), 1, `${p}.encoder_attn_layer_norm`);
        h = layerNorm(add(h, ffn(p, h, 1, config.decoder_ffn_dim)), 1, `${p}.final_layer_norm`);
      });
      n++;
      let best = 0;
      let bestScore = -Infinity;
      for (let o = 0; o < vocab; o++) {
        let s = logitsBias ? logitsBias[o] : 0;
        for (let k = 0; k < D; k++) s += h[k] * shared[o * D + k];
        if (s > bestScore) {
          bestScore = s;
          best = o;
        }
      }
      return best;
    };
  }

  /** Word → phonemes (misaki symbols); an empty string if the network stops at once. */
  return function predict(word) {
    const ids = [BOS, ...[...word].map((g) => graphemeToToken.get(g) ?? 3), EOS].slice(0, positions);
    const step = decoder(encode(ids), ids.length);
    const out = [BOS];
    while (out.length < limit) {
      const next = out.length === limit - 1 ? EOS : step(out[out.length - 1]);
      out.push(next);
      if (next === EOS) break;
    }
    return out.filter((x) => x > 3).map((x) => phonemeChars[x] ?? '').join('');
  };
}
