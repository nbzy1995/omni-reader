// Tokenizer matching spaCy en_core_web_sm (the Tokenizer algorithm of spaCy 3.8, MIT, © Explosion): whitespace,
// special cases ("don't" → do + n't), prefixes, suffixes, infixes, URLs. Rules come from spacy-tokenizer.json
// (scripts/export_spacy.py); Python regular expressions are translated to JS at load time.

/** Python regular expression (re, str) → source for a JS RegExp with the u flag. */
export function pyRegex(src) {
  let out = '';
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const n = src[i + 1];
      i++;
      if (n === 'U') {
        out += `\\u{${src.slice(i + 1, i + 9).replace(/^0+/, '') || '0'}}`;
        i += 8;
      } else if (n === 'w') out += inClass ? '\\p{L}\\p{N}_' : '[\\p{L}\\p{N}_]';
      else if (n === 'W') out += inClass ? '\\P{L}' : '[^\\p{L}\\p{N}_]'; // spaCy never uses it inside classes
      else if (n === 'd') out += '\\p{Nd}';
      else if (n === 'D') out += '\\P{Nd}';
      else if (/[A-Za-z0-9]/.test(n)) out += `\\${n}`;
      else if ('^$\\.*+?()[]{}|/'.includes(n) || (inClass && n === '-')) out += `\\${n}`;
      else out += n; // \' \! \" and the like: in u mode only syntax characters may be escaped
      continue;
    }
    if (!inClass && c === '(' && src.startsWith('(?u)', i)) {
      i += 3;
      continue;
    }
    if (c === '[' && !inClass) inClass = true;
    else if (c === ']' && inClass) inClass = false;
    else if (c === '[' && inClass) {
      out += '\\[';
      continue;
    }
    out += c;
  }
  return out;
}

/** @param {{prefix: string, suffix: string, infix: string, url: string|null, specials: Record<string, string[]>, affixed: string[]}} rules */
export function createTokenizer(rules) {
  const prefixRe = new RegExp(pyRegex(rules.prefix), 'u');
  const suffixRe = new RegExp(pyRegex(rules.suffix), 'u');
  const infixRe = new RegExp(pyRegex(rules.infix), 'gu');
  const urlRe = rules.url ? new RegExp(pyRegex(rules.url), 'u') : null;
  const specials = new Map(Object.entries(rules.specials));

  const findPrefix = (s) => {
    const m = prefixRe.exec(s);
    return m && m.index === 0 ? m[0].length : 0;
  };
  const findSuffix = (s) => {
    const m = suffixRe.exec(s);
    return m ? m[0].length : 0;
  };
  const findInfix = (s) => [...s.matchAll(infixRe)];

  function splitAffixes(string, prefixes, suffixes, withSpecials) {
    let lastSize = -1;
    while (string && string.length !== lastSize) {
      if (withSpecials && specials.has(string)) break;
      lastSize = string.length;
      const preLen = findPrefix(string);
      let prefix;
      let minusPre;
      if (preLen) {
        prefix = string.slice(0, preLen);
        minusPre = string.slice(preLen);
        if (minusPre && withSpecials && specials.has(minusPre)) {
          string = minusPre;
          prefixes.push(prefix);
          break;
        }
      }
      const sufLen = findSuffix(string.slice(preLen));
      let suffix;
      let minusSuf;
      if (sufLen) {
        suffix = string.slice(-sufLen);
        minusSuf = string.slice(0, -sufLen);
        if (minusSuf && withSpecials && specials.has(minusSuf)) {
          string = minusSuf;
          suffixes.push(suffix);
          break;
        }
      }
      if (preLen && sufLen && preLen + sufLen <= string.length) {
        string = string.slice(preLen, -sufLen);
        prefixes.push(prefix);
        suffixes.push(suffix);
      } else if (preLen) {
        string = minusPre;
        prefixes.push(prefix);
      } else if (sufLen) {
        string = minusSuf;
        suffixes.push(suffix);
      }
      if (string && withSpecials && specials.has(string)) break;
    }
    return string;
  }

  function attach(out, string, prefixes, suffixes, withSpecials) {
    out.push(...prefixes);
    if (string) {
      if (withSpecials && specials.has(string)) out.push(...specials.get(string));
      else if (urlRe && urlRe.test(string)) out.push(string);
      else {
        const matches = findInfix(string);
        if (!matches.length) out.push(string);
        else {
          let start = 0;
          for (const m of matches) {
            const s = m.index;
            const e = s + m[0].length;
            if (s === 0) continue;
            if (s !== start) out.push(string.slice(start, s));
            if (s !== e) out.push(string.slice(s, e));
            start = e;
          }
          if (string.slice(start)) out.push(string.slice(start));
        }
      }
    }
    out.push(...suffixes.reverse());
  }

  /** Span without whitespace → token strings. */
  function tokenizeSpan(span, withSpecials = true) {
    if (withSpecials && specials.has(span)) return [...specials.get(span)];
    const out = [];
    const prefixes = [];
    const suffixes = [];
    const rest = splitAffixes(span, prefixes, suffixes, withSpecials);
    attach(out, rest, prefixes, suffixes, withSpecials);
    return out;
  }

  // special cases with prefixes/suffixes are matched over the already split tokens (_apply_special_cases)
  const affixed = new Map();
  for (const key of rules.affixed) {
    const seq = tokenizeSpan(key, false);
    if (seq.length < 2 && seq[0] === key) continue;
    const first = seq[0];
    if (!affixed.has(first)) affixed.set(first, []);
    affixed.get(first).push({ key, seq });
  }

  function applySpecials(tokens) {
    if (!affixed.size) return tokens;
    const matches = [];
    tokens.forEach((t, i) => {
      for (const { key, seq } of affixed.get(t.text) ?? []) {
        if (i + seq.length > tokens.length) continue;
        // Cadence correction: a special case may not cross source whitespace.
        // Otherwise "Ph. D." is changed into "Ph.D." and its source offsets are
        // lost. spaCy's _apply_special_cases requires the full surface to match.
        if (seq.every((s, k) => tokens[i + k].text === s
          && (k === seq.length - 1 || !tokens[i + k].whitespace))) matches.push({ start: i, end: i + seq.length, key });
      }
    });
    if (!matches.length) return tokens;
    // like _filter_special_spans: longer and later first, no overlaps
    matches.sort((a, b) => (a.end - a.start) - (b.end - b.start) || a.start - b.start);
    const seen = new Set();
    const keep = [];
    for (let k = matches.length - 1; k >= 0; k--) {
      const m = matches[k];
      if (seen.has(m.start) || seen.has(m.end - 1)) continue;
      keep.push(m);
      for (let s = m.start; s < m.end; s++) seen.add(s);
    }
    keep.sort((a, b) => a.start - b.start);
    const out = [];
    let i = 0;
    for (const m of keep) {
      while (i < m.start) out.push(tokens[i++]);
      const orths = specials.get(m.key);
      const ws = tokens[m.end - 1].whitespace;
      orths.forEach((o, k) => out.push({ text: o, whitespace: k === orths.length - 1 ? ws : '' }));
      i = m.end;
    }
    while (i < tokens.length) out.push(tokens[i++]);
    return out;
  }

  /** Text → [{text, whitespace}], like a spaCy Doc (text_with_ws). */
  return function tokenize(text) {
    const tokens = [];
    const push = (span) => {
      for (const t of tokenizeSpan(span)) tokens.push({ text: t, whitespace: '' });
    };
    if (!text) return tokens;
    let start = 0;
    let inWs = /\s/u.test(text[0]);
    const chars = [...text];
    let pos = 0; // UTF-16 offset
    for (const uc of chars) {
      const ws = /\s/u.test(uc);
      if (ws !== inWs) {
        if (start < pos) push(text.slice(start, pos));
        if (uc === ' ') {
          if (tokens.length) tokens[tokens.length - 1].whitespace = ' ';
          start = pos + 1;
        } else {
          start = pos;
        }
        inWs = !inWs;
      }
      pos += uc.length;
    }
    if (start < pos) {
      push(text.slice(start));
      if (text[text.length - 1] === ' ' && !inWs) tokens[tokens.length - 1].whitespace = ' ';
    }
    return applySpecials(tokens);
  };
}
