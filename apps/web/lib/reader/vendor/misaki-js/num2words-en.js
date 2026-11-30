// English number words: the subset of num2words that misaki calls (cardinal, ordinal, year, decimals), written
// independently to give the same output (num2words itself, LGPL-2.1, is not used). misaki splits the result into
// words on [^a-z]+, so commas and hyphens do not matter; the words and the place of "and" do.

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion',
  'septillion', 'octillion', 'nonillion'];
const ORDS = { one: 'first', two: 'second', three: 'third', four: 'fourth', five: 'fifth', six: 'sixth', seven: 'seventh',
  eight: 'eighth', nine: 'ninth', twelve: 'twelfth' };

function under1000(n) {
  const words = [];
  const h = Math.floor(n / 100);
  const r = n % 100;
  if (h) words.push(`${ONES[h]} hundred`);
  if (r) {
    if (h) words.push('and');
    words.push(r < 20 ? ONES[r] : TENS[Math.floor(r / 10)] + (r % 10 ? `-${ONES[r % 10]}` : ''));
  }
  return words.join(' ');
}

/** Integer (number or BigInt) → words, as num2words(n). */
export function cardinal(value) {
  let n = BigInt(value);
  if (n < 0n) return `minus ${cardinal(-n)}`;
  if (n < 1000n) return n === 0n ? 'zero' : under1000(Number(n));
  const groups = [];
  while (n > 0n) {
    groups.push(Number(n % 1000n));
    n /= 1000n;
  }
  const parts = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    if (!groups[i]) continue;
    const text = under1000(groups[i]) + (SCALES[i] ? ` ${SCALES[i]}` : '');
    // "and" before a last group under 100, like merge() in num2words: "one thousand and one"
    if (i === 0 && groups[i] < 100 && parts.length) parts.push(`and ${text}`);
    else parts.push(text);
  }
  return parts.reduce((s, p) => (s ? `${s}${p.startsWith('and ') ? ' ' : ', '}${p}` : p), '');
}

export function ordinal(value) {
  const words = cardinal(value).split(' ');
  const last = words[words.length - 1].split('-');
  let w = last[last.length - 1];
  if (ORDS[w]) w = ORDS[w];
  else w = (w.endsWith('y') ? `${w.slice(0, -1)}ie` : w) + 'th';
  last[last.length - 1] = w;
  words[words.length - 1] = last.join('-');
  return words.join(' ');
}

export function year(value) {
  const val = Math.abs(value);
  const high = Math.floor(val / 100);
  const low = val % 100;
  let text;
  if (high === 0 || (high % 10 === 0 && low < 10) || high >= 100) text = cardinal(val);
  else text = `${cardinal(high)} ${low === 0 ? 'hundred' : low < 10 ? `oh-${cardinal(low)}` : cardinal(low)}`;
  return value < 0 ? `${text} BC` : text;
}

/** Decimal: num2words(float(s)) — the integer part in words, "point", then the fraction digits one by one. */
export function decimal(s) {
  const x = Number(s);
  const repr = String(x);
  if (!repr.includes('.')) return cardinal(BigInt(Math.trunc(x)));
  const [pre, post] = repr.split('.');
  const head = pre === '-0' ? 'minus zero' : cardinal(BigInt(pre));
  return [head, 'point', ...[...post].map((d) => ONES[Number(d)])].join(' ');
}
