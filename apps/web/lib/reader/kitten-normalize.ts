import { cardinal, ordinal, year } from './vendor/misaki-js/num2words-en.js';

/** A UTF-16 character keeps the source interval that produced it. Replacements
 * expand written forms for speech without changing the reader's source text. */
export interface MappedText {
  text: string;
  starts: number[];
  ends: number[];
}
interface MatchTools {
  keep(group?: number): MappedText;
  say(text: string, group?: number): MappedText;
}
type Rewrite = (
  match: RegExpMatchArray,
  tools: MatchTools,
) => string | MappedText | Array<string | MappedText>;

function part(value: MappedText, start: number, end: number): MappedText {
  return {
    text: value.text.slice(start, end),
    starts: value.starts.slice(start, end),
    ends: value.ends.slice(start, end),
  };
}
function spoken(text: string, source: MappedText): MappedText {
  const start = source.starts.length ? Math.min(...source.starts) : 0;
  const end = source.ends.length ? Math.max(...source.ends) : start;
  return { text, starts: Array(text.length).fill(start), ends: Array(text.length).fill(end) };
}
function join(parts: MappedText[]): MappedText {
  return {
    text: parts.map((p) => p.text).join(''),
    starts: parts.flatMap((p) => p.starts),
    ends: parts.flatMap((p) => p.ends),
  };
}
function rewrite(value: MappedText, expression: RegExp, replacement: string | Rewrite): MappedText {
  const flags = [...new Set(expression.flags + 'gd')].join('');
  const pattern = new RegExp(expression.source, flags);
  const parts: MappedText[] = [];
  let cursor = 0;
  for (const match of value.text.matchAll(pattern)) {
    const start = match.index!;
    const end = start + match[0].length;
    parts.push(part(value, cursor, start));
    const keep = (group = 0) => {
      const bounds = match.indices?.[group];
      return bounds ? part(value, bounds[0], bounds[1]) : part(value, start, start);
    };
    const say = (text: string, group = 0) => spoken(text, keep(group));
    const out = typeof replacement === 'string' ? replacement : replacement(match, { keep, say });
    for (const item of Array.isArray(out) ? out : [out])
      parts.push(typeof item === 'string' ? say(item) : item);
    cursor = end;
  }
  parts.push(part(value, cursor, value.text.length));
  return join(parts);
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const UNITS: Record<string, string> = {
  km: 'kilometres',
  mi: 'miles',
  cm: 'centimetres',
  mm: 'millimetres',
  kg: 'kilograms',
  lb: 'pounds',
  lbs: 'pounds',
  oz: 'ounces',
  ml: 'millilitres',
  l: 'litres',
  ft: 'feet',
  in: 'inches',
  hr: 'hours',
  hrs: 'hours',
  min: 'minutes',
  mins: 'minutes',
  sec: 'seconds',
  secs: 'seconds',
  ms: 'milliseconds',
  gb: 'gigabytes',
  mb: 'megabytes',
  kb: 'kilobytes',
  tb: 'terabytes',
  hz: 'hertz',
  khz: 'kilohertz',
  mhz: 'megahertz',
  ghz: 'gigahertz',
  kw: 'kilowatts',
  mph: 'miles per hour',
  kph: 'kilometres per hour',
};
const MAG: Record<string, string> = { k: 'thousand', m: 'million', b: 'billion', t: 'trillion' };
const FRACTIONS: Record<string, string> = {
  '1/2': 'a half',
  '1/3': 'a third',
  '2/3': 'two thirds',
  '1/4': 'a quarter',
  '3/4': 'three quarters',
  '1/8': 'an eighth',
};
const ABBREVIATIONS: Record<string, string> = {
  mr: 'Mister',
  mrs: 'Missus',
  ms: 'Miss',
  dr: 'Doctor',
  prof: 'Professor',
  rev: 'Reverend',
  hon: 'Honourable',
  ext: 'extension',
  approx: 'approximately',
  vs: 'versus',
  est: 'estimated',
  dept: 'department',
  univ: 'university',
  fig: 'figure',
  eq: 'equation',
  ref: 'reference',
  vol: 'volume',
  incl: 'including',
  excl: 'excluding',
  min: 'minimum',
  max: 'maximum',
  avg: 'average',
  mt: 'mount',
  ft: 'fort',
  appt: 'appointment',
  pp: 'pages',
  jr: 'Junior',
  sr: 'Senior',
  inc: 'Incorporated',
  ltd: 'Limited',
  corp: 'Corporation',
  mins: 'minutes',
  hrs: 'hours',
  wks: 'weeks',
  yrs: 'years',
};
const DAYS_MONTHS: Record<string, string> = {
  Mon: 'Monday',
  Tue: 'Tuesday',
  Tues: 'Tuesday',
  Wed: 'Wednesday',
  Weds: 'Wednesday',
  Thu: 'Thursday',
  Thur: 'Thursday',
  Thurs: 'Thursday',
  Fri: 'Friday',
  Sat: 'Saturday',
  Sun: 'Sunday',
  Jan: 'January',
  Feb: 'February',
  Mar: 'March',
  Apr: 'April',
  Jun: 'June',
  Jul: 'July',
  Aug: 'August',
  Sep: 'September',
  Sept: 'September',
  Oct: 'October',
  Nov: 'November',
  Dec: 'December',
};
const SYMBOLS: Record<string, string> = {
  '%': ' percent ',
  '&': ' and ',
  '@': ' at ',
  '+': ' plus ',
  '=': ' equals ',
  '×': ' times ',
  '÷': ' divided by ',
  '<': ' less than ',
  '>': ' greater than ',
  '~': ' about ',
  '°': ' degrees ',
  '€': ' euros ',
  '£': ' pounds ',
  '¥': ' yen ',
  '©': ' copyright ',
  '™': ' trademark ',
  '§': ' section ',
};
const ROMAN: Record<string, number> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  viii: 8,
  ix: 9,
  x: 10,
  xi: 11,
  xii: 12,
};

const card = (value: string | number) => cardinal(BigInt(String(value)));
const yearWords = (value: number) => (value >= 1100 && value <= 2099 ? year(value) : card(value));
function decimal(token: string): string {
  const value = token.replaceAll(',', '');
  if (!/[0-9]/u.test(value)) return token;
  const [whole, fraction] = value.split('.');
  return fraction === undefined
    ? card(whole)
    : `${card(whole || '0')} point ${Array.from(fraction, (d) => card(d)).join(' ')}`;
}
function finalDot(match: RegExpMatchArray, result: string): string {
  if (!match[0].endsWith('.')) return result;
  const rest = match.input!.slice(match.index! + match[0].length);
  return !rest.trim() || (/^\s/u.test(rest) && /^[A-Z]/u.test(rest.trim())) ? result + '.' : result;
}

/** Port of KittenML/KittenTTS@5802f6b, kitten_frontend/tts_norm.py.
 * The replacement order and spoken forms are the official English frontend's.
 * The additional interval map is ours; it never uses phoneme-count timing. */
export function normalizeKittenText(source: string): MappedText {
  const initial: MappedText[] = [];
  const segments = new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(source);
  for (const { segment, index } of segments) {
    const text = segment.normalize('NFKC');
    initial.push({
      text,
      starts: Array(text.length).fill(index),
      ends: Array(text.length).fill(index + segment.length),
    });
  }
  let s = join(initial);
  const r = (expression: RegExp, replacement: string | Rewrite) => {
    s = rewrite(s, expression, replacement);
  };
  r(/[’‘]/gu, "'");
  r(/[“”]/gu, '"');
  r(/—/gu, ' - ');
  r(/–/gu, '-');
  r(/…/gu, '...');
  r(/https?:\/\/\S+|www\.\S+/gu, ' link ');
  r(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/gu, ' email address ');
  r(/\be\.\s?g\./giu, 'for example,');
  r(/\bi\.\s?e\./giu, 'that is,');
  r(/\betc\./giu, 'etcetera');
  r(/\bvs\.?\b/giu, 'versus');

  r(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/gu, (m) => {
    const [y, mo, d] = m.slice(1).map(Number);
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31
      ? `${MONTHS[mo - 1]} ${ordinal(d)}, ${yearWords(y)}`
      : m[0];
  });
  r(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/gu, (m) => {
    const mo = +m[1];
    const d = +m[2];
    let y = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return m[0];
    if (y < 100) y += y < 50 ? 2000 : 1900;
    return `${MONTHS[mo - 1]} ${ordinal(d)}, ${yearWords(y)}`;
  });
  r(new RegExp(`\\b(${MONTHS.join('|')})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'giu'), (m, t) => [
    t.keep(1),
    t.say(' ', 1),
    t.say(`${ordinal(+m[2])}, `, 2),
    t.say(yearWords(+m[3]), 3),
  ]);
  r(/\b(\d{1,2}):(\d{2})(?:\s*([ap]\.?m\.?))?/giu, (m) => {
    let h = +m[1];
    const minute = +m[2];
    const ampm = (m[3] || '').toLowerCase();
    if (h > 23 || minute > 59) return m[0];
    let suffix = ampm ? (ampm.startsWith('a') ? ' AM' : ' PM') : '';
    if (!ampm && h === 0) {
      h = 12;
      suffix = ' AM';
    }
    let out: string;
    if (minute === 0) out = suffix ? card(h <= 12 ? h : h - 12) : `${card(h)} o'clock`;
    else if (minute < 10) out = `${card(h <= 12 || !suffix ? h : h - 12)} oh ${card(minute)}`;
    else out = `${card(h <= 12 || !suffix ? h : h - 12)} ${card(minute)}`;
    return finalDot(m, out + suffix);
  });
  r(/\b(\d{1,2})\s*([ap])\.?m\.?(?![a-z])/giu, (m) =>
    +m[1] >= 1 && +m[1] <= 12
      ? finalDot(m, `${card(m[1])} ${m[2].toLowerCase() === 'a' ? 'AM' : 'PM'}`)
      : m[0],
  );
  r(/\b(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]?\d{0,4}\b/gu, (m) => {
    const digits = m[0].replace(/\D/gu, '');
    if (digits.length < 7 || digits.length > 11) return m[0];
    const groups: string[] = [];
    let start = 0;
    if (digits.length === 11 && digits[0] === '1') {
      groups.push('one');
      start = 1;
    }
    for (const [a, b] of [
      [start, start + 3],
      [start + 3, start + 6],
      [start + 6, digits.length],
    ]) {
      if (a < digits.length) groups.push(Array.from(digits.slice(a, b), (d) => card(d)).join(' '));
    }
    return groups.filter(Boolean).join(', ');
  });
  r(/\$\s?(\d[\d,]*(?:\.\d+)?)(?:\s?([KkMmBbTt])\b)?/gu, (m) => {
    const amount = m[1].replaceAll(',', '');
    const suffix = (m[2] || '').toLowerCase();
    if (suffix)
      return `${Number.isInteger(+amount) ? card(amount.split('.')[0]) : decimal(amount)} ${MAG[suffix]} dollars`;
    const [d, c] = amount.split('.');
    const cents = c === undefined ? 0 : +`${c}00`.slice(0, 2);
    return `${card(d)} dollar${+d === 1 ? '' : 's'}${cents ? ` and ${card(cents)} cent${cents === 1 ? '' : 's'}` : ''}`;
  });
  r(/\b(\d+)\.(\d+)\.(\d+)\b/gu, (m) => m.slice(1).map(card).join(' point '));
  r(
    /\b(\d{1,3})\/(\d{1,3})\b/gu,
    (m) =>
      FRACTIONS[`${+m[1]}/${+m[2]}`] ??
      (+m[2] ? `${card(m[1])} ${ordinal(+m[2])}${+m[1] === 1 ? '' : 's'}` : m[0]),
  );
  r(/\b(\d[\d,]*(?:\.\d+)?)\s*([KMBT])\b/gu, (m, t) => [
    t.say(decimal(m[1]), 1),
    t.say(' ', 1),
    t.say(MAG[m[2].toLowerCase()], 2),
  ]);
  const units = Object.keys(UNITS)
    .sort((a, b) => b.length - a.length)
    .join('|');
  r(new RegExp(`\\b(\\d[\\d,]*(?:\\.\\d+)?)\\s?(${units})\\b`, 'giu'), (m, t) => {
    let unit = UNITS[m[2].toLowerCase()];
    if (['1', '1.0'].includes(m[1].replaceAll(',', '')) && unit.endsWith('s'))
      unit = unit.replace(/s+$/u, '');
    return [t.say(decimal(m[1]), 1), t.say(' ', 1), t.say(unit, 2)];
  });
  r(/([-−]?[\d.]+)\s?°\s?([CF])\b/gu, (m) => {
    const negative = /^[-−]/u.test(m[1]);
    return `${negative ? 'minus ' : ''}${decimal(negative ? m[1].slice(1) : m[1])} degrees ${m[2].toUpperCase() === 'C' ? 'Celsius' : 'Fahrenheit'}`;
  });
  r(/\bSt\.\s+(?=[A-Z])/gu, 'Saint ');
  r(/\bSt\.(?=\s*$)/gu, 'Street.');
  r(/\bSt\.(?=\s*["')])/gu, 'Street.');
  r(/\bSt\.(?!\s+[A-Z])/gu, 'Street');
  r(/\bAve\./gu, 'Avenue');
  r(/\bRd\./gu, 'Road');
  r(/\bBlvd\./gu, 'Boulevard');
  r(/\bNo\.\s*(?=\d)/gu, 'number ');
  r(/\bNos\.\s*(?=\d)/gu, 'numbers ');
  for (const [key, value] of Object.entries(DAYS_MONTHS))
    r(new RegExp(`\\b${key}\\.`, 'gu'), value);
  for (const [key, value] of Object.entries(ABBREVIATIONS))
    r(new RegExp(`\\b${key}\\.`, 'giu'), value);
  r(
    /\b((?:chapter|section|part|volume|book|act|phase|appendix|world war|type|class|figure|table|step|stage))\s+([IVX]{1,4})\b/giu,
    (m, t) =>
      ROMAN[m[2].toLowerCase()]
        ? [t.keep(1), t.say(' ', 1), t.say(card(ROMAN[m[2].toLowerCase()]), 2)]
        : t.keep(),
  );
  r(/\b(\d+)(?:st|nd|rd|th)\b/giu, (m) => ordinal(BigInt(m[1])));
  r(/\b(\d+)\s?[-–—]\s?(\d+)\b/gu, (m, t) => [
    t.say(card(m[1]), 1),
    t.say(' to '),
    t.say(card(m[2]), 2),
  ]);
  for (const [key, value] of Object.entries(SYMBOLS))
    r(new RegExp(key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'gu'), value);
  r(/(?<![\w.])[-−](\d)/gu, (m, t) => [t.say('minus '), t.keep(1)]);
  r(/\b\d[\d,]*(?:\.\d+)?\b/gu, (m) =>
    !m[0].includes(',') && /^\d{4}$/u.test(m[0]) && +m[0] >= 1100 && +m[0] <= 2099
      ? yearWords(+m[0])
      : decimal(m[0]),
  );
  r(/:/gu, ',');
  r(/[_*`^|\\/\[\]{}<>]/gu, ' ');
  r(/\s+([.,!?;])/gu, (m, t) => t.keep(1));
  r(/([.,!?;])(?=[^\s"',.!?;])/gu, (m, t) => [t.keep(1), t.say(' ', 1)]);
  // The Python tokenizer accepts all whitespace. The JS port only represents
  // ASCII separating spaces reliably, so canonicalize every remaining separator.
  // This does not alter phones: Misaki joins any nonempty whitespace with one space.
  r(/\s+/gu, ' ');
  r(/^ +| +$/gu, '');
  return s;
}
