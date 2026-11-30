// Part-of-speech tags (Penn Treebank, as spaCy en_core_web_sm) for misaki: an averaged perceptron (Honnibal 2013
// scheme) trained to reproduce spaCy on Project Gutenberg texts (scripts/train-tagger.mjs).

export const START = ['-START-', '-START2-'];
export const END = ['-END-', '-END2-'];

const isUpperChar = (c) => c !== c.toLowerCase() && c === c.toUpperCase();
const isLowerChar = (c) => c !== c.toUpperCase() && c === c.toLowerCase();

function shape(w) {
  const out = [];
  for (const c of w) {
    const s = isUpperChar(c) ? 'X' : isLowerChar(c) ? 'x' : /\p{Nd}/u.test(c) ? 'd' : c;
    if (out.length >= 3 && out[out.length - 1] === s && out[out.length - 2] === s && out[out.length - 3] === s) continue;
    out.push(s);
  }
  return out.join('');
}

function norm(w) {
  if (/^\p{Nd}{4}$/u.test(w)) return '!YEAR';
  if (/^[\p{Nd}.,]+$/u.test(w) && /\p{Nd}/u.test(w)) return '!DIGITS';
  return w.toLowerCase();
}

const tail = (s, n) => [...s].slice(-n).join('');
const head = (s, n) => [...s].slice(0, n).join('');

/** Features of word i; words is padded with START/END (word i is words[i + 2]); p1/p2 are the two previous tags. */
export function features(words, i, p1, p2) {
  const j = i + 2;
  const w = words[j];
  const n = norm(w);
  const sh = shape(w);
  const pw1 = norm(words[j - 1]);
  const pw2 = norm(words[j - 2]);
  const nw1 = norm(words[j + 1]);
  return [
    'b', `w ${n}`, `s3 ${tail(n, 3)}`, `s2 ${tail(n, 2)}`, `s1 ${tail(n, 1)}`, `r1 ${head(n, 1)}`, `r2 ${head(n, 2)}`,
    `sh ${sh}`, `shf ${sh} ${i === 0 ? 'F' : 'M'}`, `wc ${w}`,
    `t1 ${p1}`, `t2 ${p2}`, `t12 ${p1} ${p2}`, `t1w ${p1} ${n}`,
    `w1 ${pw1}`, `w1s ${tail(pw1, 3)}`, `w2 ${pw2}`,
    `n1 ${nw1}`, `n1s ${tail(nw1, 3)}`, `n1sh ${shape(words[j + 1])}`, `n2 ${norm(words[j + 2])}`,
    `wn1 ${n} ${nw1}`, `w1w ${pw1} ${n}`,
  ];
}

/** @param {{tags: string[], tagdict: Record<string, string>, weights: Record<string, Record<string, number>>}} model */
export function createTagger(model) {
  const tagdict = new Map(Object.entries(model.tagdict));
  const tags = [...model.tags].sort();
  const index = new Map(tags.map((t, i) => [t, i]));
  // feature → (tag, weight) pairs in typed arrays
  const weights = new Map();
  for (const [f, ws] of Object.entries(model.weights)) {
    const keys = Object.keys(ws);
    weights.set(f, { idx: Uint8Array.from(keys, (t) => index.get(t)), w: Float32Array.from(keys, (t) => ws[t]) });
  }
  const punct = new Set(['.', ',', ':', '``', "''", '-LRB-', '-RRB-', 'HYPH', 'NFP', '$', '#'].map((t) => index.get(t)));

  function predict(feats, alnum) {
    const scores = new Float64Array(tags.length);
    for (const f of feats) {
      const ws = weights.get(f);
      if (ws) for (let k = 0; k < ws.idx.length; k++) scores[ws.idx[k]] += ws.w[k];
    }
    let best = -1;
    for (let k = 0; k < tags.length; k++) {
      if (alnum && punct.has(k)) continue; // a word with letters or digits never gets a punctuation tag
      if (best < 0 || scores[k] >= scores[best]) best = k; // ties go to the later tag, as in training
    }
    return tags[best];
  }

  // Rules for what the training books lack: currency symbols and addresses, tagged as spaCy does
  const rule = (w) => {
    if (/^(?:[A-Z]{1,2})?[$£€¥₽₹₩]$/u.test(w)) return '$';
    if (/^(?:https?:\/\/|www\.)\S+$|^[^\s@]+@[^\s@]+\.[^\s@]+$/iu.test(w)) return 'ADD';
    return null;
  };

  /** Sentence words → tags. */
  return function tag(words) {
    const padded = [...START, ...words, ...END];
    let [p1, p2] = START;
    return words.map((w, i) => {
      const t = rule(w) ?? tagdict.get(w) ?? predict(features(padded, i, p1, p2), /[\p{L}\p{N}]/u.test(w));
      p2 = p1;
      p1 = t;
      return t;
    });
  };
}
