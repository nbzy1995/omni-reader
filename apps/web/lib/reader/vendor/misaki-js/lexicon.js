// Dictionary G2P of misaki (hexgrad/misaki 0.9.4, misaki/en.py, class Lexicon; Apache-2.0, © hexgrad) ported to JS
// with the same rules: gold/silver lexicons, parts of speech, -s/-ed/-ing endings, numbers and currencies, acronyms,
// function words by context. misaki's [text](/phonemes/) markup is not supported.
import { cardinal, decimal, ordinal, year } from './num2words-en.js';

export const PRIMARY = 'ˈ';
export const SECONDARY = 'ˌ';
const STRESSES = new Set([SECONDARY, PRIMARY]);
export const VOWELS = new Set('AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ');
export const CONSONANTS = new Set('bdfhjklmnpstvwzðŋɡɹɾʃʒʤʧθ');
const US_TAUS = new Set('AIOWYiuæɑəɛɪɹʊʌ');
const CURRENCIES = { $: ['dollar', 'cent'], '£': ['pound', 'pence'], '€': ['euro', 'cent'] };
const ORDINALS = new Set(['st', 'nd', 'rd', 'th']);
const ADD_SYMBOLS = { '.': 'dot', '/': 'slash' };
const SYMBOLS = { '%': 'percent', '&': 'and', '+': 'plus', '@': 'at' };
export { CURRENCIES };

const lower = (s) => s.toLowerCase();
const upper = (s) => s.toUpperCase();
export const isLower = (s) => s === lower(s);
export const isUpper = (s) => s === upper(s);
export const isAlpha = (s) => /^\p{L}+$/u.test(s);
export const isDigits = (s) => /^[0-9]+$/.test(s);
const capitalize = (s) => (s ? upper(s[0]) + lower(s.slice(1)) : s);
// LEXICON_ORDS: ' - A-Z a-z
const lexiconChars = (s) => /^[-'A-Za-z]*$/.test(s);

export function applyStress(ps, stress) {
  const restress = (p) => {
    const chars = [...p];
    const pos = chars.map((c, i) => {
      if (!STRESSES.has(c)) return i;
      const j = chars.findIndex((v, k) => k >= i && VOWELS.has(v));
      return j < 0 ? i : j - 0.5;
    });
    return chars.map((c, i) => [pos[i], c]).sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
      .map((x) => x[1]).join('');
  };
  const hasStress = () => [...STRESSES].some((s) => ps.includes(s));
  const hasVowel = () => [...ps].some((c) => VOWELS.has(c));
  if (stress == null) return ps;
  if (stress < -1) return ps.replaceAll(PRIMARY, '').replaceAll(SECONDARY, '');
  if (stress === -1 || ((stress === 0 || stress === -0.5) && ps.includes(PRIMARY))) {
    return ps.replaceAll(SECONDARY, '').replaceAll(PRIMARY, SECONDARY);
  }
  if ((stress === 0 || stress === 0.5 || stress === 1) && !hasStress()) {
    return hasVowel() ? restress(SECONDARY + ps) : ps;
  }
  if (stress >= 1 && !ps.includes(PRIMARY) && ps.includes(SECONDARY)) return ps.replaceAll(SECONDARY, PRIMARY);
  if (stress > 1 && !hasStress()) return hasVowel() ? restress(PRIMARY + ps) : ps;
  return ps;
}

function growDictionary(obj) {
  const d = new Map(Object.entries(obj));
  const extra = new Map();
  for (const [k, v] of d) {
    if (k.length < 2) continue;
    if (k === lower(k)) {
      if (k !== capitalize(k)) extra.set(capitalize(k), v);
    } else if (k === capitalize(lower(k))) {
      extra.set(lower(k), v);
    }
  }
  for (const [k, v] of d) extra.set(k, v);
  return extra;
}

export function parentTag(tag) {
  if (tag == null) return tag;
  if (tag.startsWith('VB')) return 'VERB';
  if (tag.startsWith('NN')) return 'NOUN';
  if (tag.startsWith('ADV') || tag.startsWith('RB')) return 'ADV';
  if (tag.startsWith('ADJ') || tag.startsWith('JJ')) return 'ADJ';
  return tag;
}

const has = (o, k) => k != null && Object.hasOwn(o, k);

export class Lexicon {
  /** @param {{gold: object, silver: object, british: boolean}} data — misaki's us_/gb_gold.json and silver.json */
  constructor({ gold, silver, british }) {
    this.british = british;
    this.capStresses = [0.5, 2];
    this.golds = growDictionary(gold);
    this.silvers = growDictionary(silver);
  }

  getNNP(word) {
    const ps = [];
    for (const c of word) {
      if (!isAlpha(c)) continue;
      const p = this.golds.get(upper(c));
      if (p == null) return [null, null];
      ps.push(p);
    }
    const s = applyStress(ps.join(''), 0);
    const i = s.lastIndexOf(SECONDARY);
    return [i < 0 ? s : s.slice(0, i) + PRIMARY + s.slice(i + 1), 3];
  }

  getSpecialCase(word, tag, stress, ctx) {
    const t = tag ?? '';
    if (tag === 'ADD' && has(ADD_SYMBOLS, word)) return this.lookup(ADD_SYMBOLS[word], null, -0.5, ctx);
    if (has(SYMBOLS, word)) return this.lookup(SYMBOLS[word], null, null, ctx);
    const stripped = word.replace(/^\.+|\.+$/g, '');
    if (stripped.includes('.') && isAlpha(word.replaceAll('.', ''))
      && Math.max(...word.split('.').map((x) => x.length)) < 3) return this.getNNP(word);
    if (word === 'a' || word === 'A') return [tag === 'DT' ? 'ɐ' : 'ˈA', 4];
    if (['am', 'Am', 'AM'].includes(word)) {
      if (t.startsWith('NN')) return this.getNNP(word);
      if (ctx.futureVowel == null || word !== 'am' || (stress && stress > 0)) return [this.golds.get('am'), 4];
      return ['ɐm', 4];
    }
    if (['an', 'An', 'AN'].includes(word)) {
      if (word === 'AN' && t.startsWith('NN')) return this.getNNP(word);
      return ['ɐn', 4];
    }
    if (word === 'I' && tag === 'PRP') return [`${SECONDARY}I`, 4];
    if (['by', 'By', 'BY'].includes(word) && parentTag(tag) === 'ADV') return ['bˈI', 4];
    if (word === 'to' || word === 'To' || (word === 'TO' && (tag === 'TO' || tag === 'IN'))) {
      return [ctx.futureVowel == null ? this.golds.get('to') : ctx.futureVowel ? 'tʊ' : 'tə', 4];
    }
    if (word === 'in' || word === 'In' || (word === 'IN' && tag !== 'NNP')) {
      return [(ctx.futureVowel == null || tag !== 'IN' ? PRIMARY : '') + 'ɪn', 4];
    }
    if (word === 'the' || word === 'The' || (word === 'THE' && tag === 'DT')) return [ctx.futureVowel === true ? 'ði' : 'ðə', 4];
    if (tag === 'IN' && /^vs\.?$/i.test(word)) return this.lookup('versus', null, null, ctx);
    if (['used', 'Used', 'USED'].includes(word)) {
      const u = this.golds.get('used');
      return [(tag === 'VBD' || tag === 'JJ') && ctx.futureTo ? u.VBD : u.DEFAULT, 4];
    }
    return [null, null];
  }

  isKnown(word) {
    if (this.golds.has(word) || has(SYMBOLS, word) || this.silvers.has(word)) return true;
    if (!isAlpha(word) || !lexiconChars(word)) return false;
    if (word.length === 1) return true;
    if (word === upper(word) && this.golds.has(lower(word))) return true;
    return word.slice(1) === upper(word.slice(1));
  }

  lookup(word, tag, stress, ctx) {
    let isNNP = null;
    if (word === upper(word) && !this.golds.has(word)) {
      word = lower(word);
      isNNP = tag === 'NNP';
    }
    let ps = this.golds.get(word) ?? null;
    let rating = 4;
    if (ps == null && !isNNP) {
      ps = this.silvers.get(word) ?? null;
      rating = 3;
    }
    if (ps && typeof ps === 'object') {
      if (ctx && ctx.futureVowel == null && has(ps, 'None')) tag = 'None';
      else if (!has(ps, tag)) tag = parentTag(tag);
      ps = has(ps, tag) ? ps[tag] : ps.DEFAULT;
    }
    if (ps == null || (isNNP && !ps.includes(PRIMARY))) {
      const [p, r] = this.getNNP(word);
      if (p != null) return [p, r];
      ps = null;
    }
    return [ps == null ? null : applyStress(ps, stress), rating];
  }

  _s(stem) {
    if (!stem) return null;
    const last = stem[stem.length - 1];
    if ('ptkfθ'.includes(last)) return `${stem}s`;
    if ('szʃʒʧʤ'.includes(last)) return `${stem}${this.british ? 'ɪ' : 'ᵻ'}z`;
    return `${stem}z`;
  }

  stemS(word, tag, stress, ctx) {
    if (word.length < 3 || !word.endsWith('s')) return [null, null];
    let stem;
    if (!word.endsWith('ss') && this.isKnown(word.slice(0, -1))) stem = word.slice(0, -1);
    else if ((word.endsWith("'s") || (word.length > 4 && word.endsWith('es') && !word.endsWith('ies')))
      && this.isKnown(word.slice(0, -2))) stem = word.slice(0, -2);
    else if (word.length > 4 && word.endsWith('ies') && this.isKnown(`${word.slice(0, -3)}y`)) stem = `${word.slice(0, -3)}y`;
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._s(ps), rating];
  }

  _ed(stem) {
    if (!stem) return null;
    const last = stem[stem.length - 1];
    if ('pkfθʃsʧ'.includes(last)) return `${stem}t`;
    if (last === 'd') return `${stem}${this.british ? 'ɪ' : 'ᵻ'}d`;
    if (last !== 't') return `${stem}d`;
    if (this.british || stem.length < 2) return `${stem}ɪd`;
    if (US_TAUS.has(stem[stem.length - 2])) return `${stem.slice(0, -1)}ɾᵻd`;
    return `${stem}ᵻd`;
  }

  stemEd(word, tag, stress, ctx) {
    if (word.length < 4 || !word.endsWith('d')) return [null, null];
    let stem;
    if (!word.endsWith('dd') && this.isKnown(word.slice(0, -1))) stem = word.slice(0, -1);
    else if (word.length > 4 && word.endsWith('ed') && !word.endsWith('eed') && this.isKnown(word.slice(0, -2))) stem = word.slice(0, -2);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._ed(ps), rating];
  }

  _ing(stem) {
    if (!stem) return null;
    const last = stem[stem.length - 1];
    if (this.british) {
      if (last === 'ə' || last === 'ː') return null;
    } else if (stem.length > 1 && last === 't' && US_TAUS.has(stem[stem.length - 2])) {
      return `${stem.slice(0, -1)}ɾɪŋ`;
    }
    return `${stem}ɪŋ`;
  }

  stemIng(word, tag, stress, ctx) {
    if (word.length < 5 || !word.endsWith('ing')) return [null, null];
    let stem;
    if (word.length > 5 && this.isKnown(word.slice(0, -3))) stem = word.slice(0, -3);
    else if (this.isKnown(`${word.slice(0, -3)}e`)) stem = `${word.slice(0, -3)}e`;
    else if (word.length > 5 && /([bcdgklmnprstvxz])\1ing$|cking$/.test(word) && this.isKnown(word.slice(0, -4))) stem = word.slice(0, -4);
    else return [null, null];
    const [ps, rating] = this.lookup(stem, tag, stress, ctx);
    return [this._ing(ps), rating];
  }

  getWord(word, tag, stress, ctx) {
    const special = this.getSpecialCase(word, tag, stress, ctx);
    if (special[0] != null) return special;
    const wl = lower(word);
    if (word.length > 1 && isAlpha(word.replaceAll("'", '')) && word !== wl && (tag !== 'NNP' || word.length > 7)
      && !this.golds.has(word) && !this.silvers.has(word) && (word === upper(word) || word.slice(1) === lower(word.slice(1)))
      && (this.golds.has(wl) || this.silvers.has(wl)
        || [this.stemS, this.stemEd, this.stemIng].some((fn) => fn.call(this, wl, tag, stress, ctx)[0]))) {
      word = wl;
    }
    if (this.isKnown(word)) return this.lookup(word, tag, stress, ctx);
    if (word.endsWith("s'") && this.isKnown(`${word.slice(0, -2)}'s`)) return this.lookup(`${word.slice(0, -2)}'s`, tag, stress, ctx);
    if (word.endsWith("'") && this.isKnown(word.slice(0, -1))) return this.lookup(word.slice(0, -1), tag, stress, ctx);
    let r = this.stemS(word, tag, stress, ctx);
    if (r[0] != null) return r;
    r = this.stemEd(word, tag, stress, ctx);
    if (r[0] != null) return r;
    r = this.stemIng(word, tag, stress == null ? 0.5 : stress, ctx);
    if (r[0] != null) return r;
    return [null, null];
  }

  static isCurrency(word) {
    if (!word.includes('.')) return true;
    if (word.split('.').length > 2) return false;
    const cents = word.split('.')[1];
    return cents.length < 3; // set(cents) == {0} is never true in misaki (it compares with a number)
  }

  getNumber(word, currency, isHead) {
    const m = word.match(/[a-z']+$/);
    const suffix = m ? m[0] : null;
    if (suffix) word = word.slice(0, -suffix.length);
    const result = [];
    if (word.startsWith('-')) {
      result.push(this.lookup('minus', null, null, null));
      word = word.slice(1);
    }
    const extendNum = (num, escape = false) => {
      const splits = (escape ? num : cardinal(num)).split(/[^a-z]+/);
      for (const w of splits) {
        if (w !== 'and') result.push(this.lookup(w, null, w === 'point' ? -2 : null, null));
      }
    };
    if (isDigits(word) && ORDINALS.has(suffix)) {
      extendNum(ordinal(word), true);
    } else if (!result.length && word.length === 4 && !has(CURRENCIES, currency) && isDigits(word)) {
      extendNum(year(Number(word)), true);
    } else if (!isHead && !word.includes('.')) {
      const num = word.replaceAll(',', '');
      if (num[0] === '0' || num.length > 3) {
        for (const n of num) extendNum(n);
      } else if (num.length === 3 && !num.endsWith('00')) {
        extendNum(num[0]);
        if (num[1] === '0') {
          result.push(this.lookup('O', null, -2, null));
          extendNum(num[2]);
        } else {
          extendNum(num.slice(1));
        }
      } else {
        extendNum(num);
      }
    } else if (word.split('.').length > 2 || !isHead) {
      for (const num of word.replaceAll(',', '').split('.')) {
        if (!num) continue;
        if (num[0] === '0' || (num.length !== 2 && [...num.slice(1)].some((n) => n !== '0'))) {
          for (const n of num) extendNum(n);
        } else {
          extendNum(num);
        }
      }
    } else if (has(CURRENCIES, currency) && Lexicon.isCurrency(word)) {
      const units = CURRENCIES[currency];
      let pairs = word.replaceAll(',', '').split('.').slice(0, 2)
        .map((num, i) => [num ? Number(num) : 0, units[i]]);
      if (pairs.length > 1) {
        if (pairs[1][0] === 0) pairs = pairs.slice(0, 1);
        else if (pairs[0][0] === 0) pairs = pairs.slice(1);
      }
      pairs.forEach(([num, unit], i) => {
        if (i > 0) result.push(this.lookup('and', null, null, null));
        extendNum(num);
        result.push(Math.abs(num) !== 1 && unit !== 'pence' ? this.stemS(`${unit}s`, null, null, null) : this.lookup(unit, null, null, null));
      });
    } else {
      let text;
      if (isDigits(word)) text = cardinal(word);
      else if (!word.includes('.')) {
        const n = word.replaceAll(',', '');
        text = ORDINALS.has(suffix) ? ordinal(n) : cardinal(n);
      } else {
        const w = word.replaceAll(',', '');
        text = w[0] === '.' ? `point ${[...w.slice(1)].map((n) => cardinal(n)).join(' ')}` : decimal(w);
      }
      extendNum(text, true);
    }
    if (!result.length || result.some((r) => r[0] == null)) return [null, null];
    const ps = result.map((r) => r[0]).join(' ');
    const rating = Math.min(...result.map((r) => r[1]));
    if (suffix === 's' || suffix === "'s") return [this._s(ps), rating];
    if (suffix === 'ed' || suffix === "'d") return [this._ed(ps), rating];
    if (suffix === 'ing') return [this._ing(ps), rating];
    return [ps, rating];
  }

  appendCurrency(ps, currency) {
    if (!currency) return ps;
    const c = CURRENCIES[currency];
    const name = c ? this.stemS(`${c[0]}s`, null, null, null)[0] : null;
    return name ? `${ps} ${name}` : ps;
  }

  static isNumber(word, isHead) {
    if (![...word].some((c) => isDigits(c))) return false;
    for (const s of ['ing', "'d", 'ed', "'s", ...ORDINALS, 's']) {
      if (word.endsWith(s)) {
        word = word.slice(0, -s.length);
        break;
      }
    }
    return [...word].every((c, i) => isDigits(c) || c === ',' || c === '.' || (isHead && i === 0 && c === '-'));
  }

  /** Token {text, alias, tag, currency, stress, isHead} → [phonemes | null, rating]. */
  call(tk, ctx) {
    let word = (tk.alias ?? tk.text).replaceAll('‘', "'").replaceAll('’', "'").normalize('NFKC');
    const stress = isLower(word) ? null : this.capStresses[word === upper(word) ? 1 : 0];
    const [ps, rating] = this.getWord(word, tk.tag, stress, ctx);
    if (ps != null) return [applyStress(this.appendCurrency(ps, tk.currency), tk.stress), rating];
    if (Lexicon.isNumber(word, tk.isHead)) {
      const [p, r] = this.getNumber(word, tk.currency, tk.isHead);
      return [p == null ? null : applyStress(p, tk.stress), r];
    }
    return [null, null];
  }
}
