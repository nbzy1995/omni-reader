// Tagged tokens → Kokoro phonemes: a port of the G2P class of misaki (misaki/en.py; Apache-2.0, © hexgrad) with the
// same rules. Tokens and part-of-speech tags (as spaCy en_core_web_sm) come from tokenizer.js and tagger.js, words
// from lexicon.js, out-of-vocabulary words from BART (bart.js). Output matches KPipeline.en_tokenize in kokoro:
// token phonemes joined by spaces.
import { applyStress, CONSONANTS, CURRENCIES, isAlpha, isDigits, Lexicon, PRIMARY, VOWELS } from './lexicon.js';

const SUBTOKEN_RE = /^['‘’]+|\p{Lu}(?=\p{Lu}\p{Ll})|(?:^-)?(?:\d?[,.]?\d)+|[-_]+|['‘’]{2,}|\p{L}*?(?:['‘’]\p{L})*?\p{Ll}(?=\p{Lu})|\p{L}+(?:['‘’]\p{L})*|[^-_\p{L}'‘’\d]|['‘’]+$/gu;
const SUBTOKEN_JUNKS = new Set("',-._‘’/");
const PUNCTS = new Set(';:,.!?—…"“”');
const NON_QUOTE_PUNCTS = new Set([...PUNCTS].filter((p) => !'"“”'.includes(p)));
const PUNCT_TAGS = new Set(['.', ',', '-LRB-', '-RRB-', '``', '""', "''", ':', '$', '#', 'NFP']);
const PUNCT_TAG_PHONEMES = { '-LRB-': '(', '-RRB-': ')', '``': '“', '""': '”', "''": '”' };
const DIPHTHONGS = new Set('AIOQWYʤʧ');

const stressWeight = (ps) => (ps ? [...ps].reduce((a, c) => a + (DIPHTHONGS.has(c) ? 2 : 1), 0) : 0);
const subtokenize = (word) => word.match(SUBTOKEN_RE) ?? [];
const isSpace = (c) => /\s/.test(c);

const token = (o) => ({
  text: '', tag: null, whitespace: '', phonemes: null, rating: null,
  isHead: true, alias: null, stress: null, currency: null, prespace: false, ...o,
});

function mergeTokens(tokens, unk) {
  const stress = new Set(tokens.map((t) => t.stress).filter((s) => s != null));
  const currency = tokens.map((t) => t.currency).filter((c) => c != null).sort();
  let phonemes = null;
  if (unk != null) {
    phonemes = '';
    for (const tk of tokens) {
      if (tk.prespace && phonemes && !isSpace(phonemes[phonemes.length - 1]) && tk.phonemes) phonemes += ' ';
      phonemes += tk.phonemes == null ? unk : tk.phonemes;
    }
  }
  const weight = (t) => [...t.text].reduce((a, c) => a + (c === c.toLowerCase() ? 1 : 2), 0);
  const tagged = tokens.reduce((best, t) => (weight(t) > weight(best) ? t : best), tokens[0]);
  return token({
    text: tokens.slice(0, -1).map((t) => t.text + t.whitespace).join('') + tokens[tokens.length - 1].text,
    tag: tagged.tag,
    whitespace: tokens[tokens.length - 1].whitespace,
    phonemes,
    isHead: tokens[0].isHead,
    stress: stress.size === 1 ? [...stress][0] : null,
    currency: currency.length ? currency[currency.length - 1] : null,
    prespace: tokens[0].prespace,
  });
}

function retokenize(tokens) {
  const words = [];
  let currency = null;
  tokens.forEach((tok, i) => {
    const tks = tok.alias == null && tok.phonemes == null
      ? subtokenize(tok.text).map((t) => token({ text: t, tag: tok.tag, stress: tok.stress }))
      : [tok];
    if (!tks.length) return;
    tks[tks.length - 1].whitespace = tok.whitespace;
    tks.forEach((tk, j) => {
      if (tk.alias != null || tk.phonemes != null) {
        // already resolved
      } else if (tk.tag === '$' && Object.hasOwn(CURRENCIES, tk.text)) {
        currency = tk.text;
        tk.phonemes = '';
        tk.rating = 4;
      } else if (tk.tag === ':' && (tk.text === '-' || tk.text === '–')) {
        tk.phonemes = '—';
        tk.rating = 3;
      } else if (PUNCT_TAGS.has(tk.tag) && ![...tk.text].every((c) => /[a-z]/.test(c.toLowerCase()))) {
        tk.phonemes = PUNCT_TAG_PHONEMES[tk.tag] ?? [...tk.text].filter((c) => PUNCTS.has(c)).join('');
        tk.rating = 4;
      } else if (currency != null) {
        if (tk.tag !== 'CD') currency = null;
        else if (j + 1 === tks.length && (i + 1 === tokens.length || tokens[i + 1].tag !== 'CD')) tk.currency = currency;
      } else if (j > 0 && j < tks.length - 1 && tk.text === '2'
        && isAlpha(tks[j - 1].text.slice(-1) + tks[j + 1].text[0])) {
        tk.alias = 'to';
      }
      const last = words[words.length - 1];
      if (tk.alias != null || tk.phonemes != null) words.push(tk);
      else if (Array.isArray(last) && !last[last.length - 1].whitespace) {
        tk.isHead = false;
        last.push(tk);
      } else words.push(tk.whitespace ? tk : [tk]);
    });
  });
  return words.map((w) => (Array.isArray(w) && w.length === 1 ? w[0] : w));
}

function tokenContext(ctx, ps, tk) {
  let vowel = ctx.futureVowel;
  if (ps) {
    for (const c of ps) {
      if (VOWELS.has(c) || CONSONANTS.has(c) || NON_QUOTE_PUNCTS.has(c)) {
        vowel = NON_QUOTE_PUNCTS.has(c) ? null : VOWELS.has(c);
        break;
      }
    }
  }
  const futureTo = tk.text === 'to' || tk.text === 'To' || (tk.text === 'TO' && (tk.tag === 'TO' || tk.tag === 'IN'));
  return { futureVowel: vowel, futureTo };
}

function resolveTokens(tokens) {
  const text = tokens.slice(0, -1).map((t) => t.text + t.whitespace).join('') + tokens[tokens.length - 1].text;
  const classes = new Set([...text].filter((c) => !SUBTOKEN_JUNKS.has(c)).map((c) => (isAlpha(c) ? 0 : isDigits(c) ? 1 : 2)));
  const prespace = text.includes(' ') || text.includes('/') || classes.size > 1;
  tokens.forEach((tk, i) => {
    if (tk.phonemes == null) {
      if (i === tokens.length - 1 && NON_QUOTE_PUNCTS.has(tk.text)) {
        tk.phonemes = tk.text;
        tk.rating = 3;
      } else if ([...tk.text].every((c) => SUBTOKEN_JUNKS.has(c))) {
        tk.phonemes = '';
        tk.rating = 3;
      }
    } else if (i > 0) {
      tk.prespace = prespace;
    }
  });
  if (prespace) return;
  let idx = tokens.map((tk, i) => [tk.phonemes?.includes(PRIMARY) ? 1 : 0, stressWeight(tk.phonemes), i]).filter((x) => tokens[x[2]].phonemes);
  if (idx.length === 2 && tokens[idx[0][2]].text.length === 1) {
    const i = idx[1][2];
    tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5);
    return;
  }
  if (idx.length < 2 || idx.reduce((a, x) => a + x[0], 0) <= Math.floor((idx.length + 1) / 2)) return;
  idx = idx.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).slice(0, Math.floor(idx.length / 2));
  for (const [, , i] of idx) tokens[i].phonemes = applyStress(tokens[i].phonemes, -0.5);
}

/**
 * @param {{lexicon: Lexicon, fallback?: (word: string) => string, unk?: string}} o
 * @returns {(tagged: {text: string, tag: string, whitespace: string}[]) => {phonemes: string, tokens: object[]}}
 */
export function createG2P({ lexicon, fallback = null, unk = '' }) {
  const lex = (tk, ctx) => lexicon.call(tk, ctx);
  const fb = (tk) => (fallback ? [fallback(tk.text), 1] : [null, null]);

  return function g2p(tagged) {
    const words = retokenize(tagged.map((t) => token({ text: t.text, tag: t.tag, whitespace: t.whitespace })));
    let ctx = { futureVowel: null, futureTo: false };
    for (let i = words.length - 1; i >= 0; i--) {
      const w = words[i];
      if (!Array.isArray(w)) {
        if (w.phonemes == null) [w.phonemes, w.rating] = lex({ ...w }, ctx);
        if (w.phonemes == null && fallback) [w.phonemes, w.rating] = fb(w);
        ctx = tokenContext(ctx, w.phonemes, w);
        continue;
      }
      let left = 0;
      let right = w.length;
      let shouldFallback = false;
      while (left < right) {
        const part = w.slice(left, right);
        const tk = part.some((t) => t.alias != null || t.phonemes != null) ? null : mergeTokens(part);
        const [ps, rating] = tk == null ? [null, null] : lex(tk, ctx);
        if (ps != null) {
          w[left].phonemes = ps;
          w[left].rating = rating;
          for (const x of w.slice(left + 1, right)) x.phonemes = '';
          ctx = tokenContext(ctx, ps, tk);
          right = left;
          left = 0;
        } else if (left + 1 < right) {
          left += 1;
        } else {
          right -= 1;
          const t = w[right];
          if (t.phonemes == null) {
            if ([...t.text].every((c) => SUBTOKEN_JUNKS.has(c))) {
              t.phonemes = '';
              t.rating = 3;
            } else if (fallback) {
              shouldFallback = true;
              break;
            }
          }
          left = 0;
        }
      }
      if (shouldFallback) {
        [w[0].phonemes, w[0].rating] = fb(mergeTokens(w));
        for (const x of w.slice(1)) x.phonemes = '';
      } else {
        resolveTokens(w);
      }
    }
    const tokens = words.map((w) => (Array.isArray(w) ? mergeTokens(w, unk) : w));
    for (const tk of tokens) if (tk.phonemes) tk.phonemes = tk.phonemes.replaceAll('ɾ', 'T').replaceAll('ʔ', 't');
    const phonemes = tokens.map((t) => (t.phonemes ?? unk) + (t.whitespace ? ' ' : '')).join('').trim();
    return { phonemes, tokens };
  };
}

export { Lexicon };
