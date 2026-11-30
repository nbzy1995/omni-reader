import { createBart } from './vendor/misaki-js/bart.js';
import { createG2P, Lexicon } from './vendor/misaki-js/g2p.js';
import { createTagger } from './vendor/misaki-js/tagger.js';
import { createTokenizer } from './vendor/misaki-js/tokenizer.js';
import { normalizeKittenText } from './kitten-normalize';
import type { KittenPhonemeGroup } from './kitten-engine';

type LexiconData = ConstructorParameters<typeof Lexicon>[0]['gold'];
export interface KittenFrontendAssets {
  gold: LexiconData;
  silver: LexiconData;
  tokenizer: Parameters<typeof createTokenizer>[0];
  tagger: Parameters<typeof createTagger>[0];
  /** Official Kitten g2p/cmu_misaki_us.json, not ARPAbet CMUdict. */
  cmu: Record<string, string>;
  /** misaki-js's tensor-layout manifest for the official US BART weights. */
  bartConfig: Parameters<typeof createBart>[0];
  bartWeights: Float32Array | ArrayBuffer;
}
export interface KittenPreparedPhrase {
  ids: BigInt64Array;
  groups: KittenPhonemeGroup[];
  phonemes: string;
  /** Disclosed front-end fallback use. No dropped/unread words are accepted. */
  fallback: Array<{ text: string; source: string }>;
  /** Layout/trademark marks with no speech in Kitten's official fallback. */
  ignoredMarks: string[];
}
interface SpokenToken {
  text: string;
  whitespace: string;
  phonemes: string | null;
}
interface SourceWord {
  start: number;
  end: number;
}

const MAX_SOURCE_LENGTH = 8_000;
const MAX_PHONEMES = 350;
const DIGITS = 'zero one two three four five six seven eight nine'.split(' ');
const TRANSLIT: Record<string, string> = {
  ø: 'o',
  Ø: 'O',
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ł: 'l',
  Ł: 'L',
  đ: 'd',
  Đ: 'D',
  '’': "'",
};
/** Frozen Kitten phonemize_v1.FOLD. */
const FOLD: Record<string, string> = {
  '\u032a': '',
  '\u0329': '',
  '\u030d': '',
  '\u032f': '',
  ɭ: 'l',
  ɫ: 'l',
  ɵ: 'ø',
  ε: 'ɛ',
  '\u0005': '',
  '\u0006': '',
  '\u0007': '',
  '\u0008': '',
  '{': '',
  '}': '',
  '[': '',
  ']': '',
  '¿': '',
  '¡': '',
  '\u202f': ' ',
};

export class KittenFrontendError extends Error {
  constructor(
    readonly code: 'PHONEME_ALIGNMENT' | 'PHONEME_LIMIT' | 'UNSUPPORTED_TEXT',
    message: string,
  ) {
    super(`Cannot read this passage with Kitten: ${message}`);
    this.name = 'KittenFrontendError';
  }
}
const fail = (message: string, code: KittenFrontendError['code'] = 'PHONEME_ALIGNMENT') =>
  new KittenFrontendError(code, message);

function foldPhones(phones: string, vocab: Record<string, number>): string[] {
  const folded = Array.from(phones, (c) => (Object.hasOwn(FOLD, c) ? FOLD[c] : c)).join('');
  const result = Array.from(folded);
  for (const phone of result) {
    if (!Object.hasOwn(vocab, phone) || !Number.isSafeInteger(vocab[phone]) || vocab[phone] < 1) {
      throw fail(
        'the pronunciation contains a symbol outside this model’s vocabulary. No text was skipped.',
      );
    }
  }
  return result;
}

/**
 * Browser frontend for KittenTTS 2 Pico English. The Misaki lexicon and rules,
 * CMU fallback, BART tensors and frozen v1 folds follow Kitten's Python frontend.
 * The vendored JS POS tagger is an approximation of spaCy's tagger, not spaCy.
 * Source ownership comes from emitted token text and normalization intervals;
 * there is no timing estimate, isolated-word audio, or eSpeak fallback here.
 *
 * Factory input is already verified by the model installer. This module does not
 * fetch, cache, install or retain a second model. Dispose releases its closures.
 */
export function createKittenFrontend(assets: KittenFrontendAssets): {
  prepare(text: string, vocab: Record<string, number>): Promise<KittenPreparedPhrase>;
  dispose(): void;
} {
  if (!assets || !assets.cmu || typeof assets.cmu !== 'object' || !assets.bartConfig?.config)
    throw fail('the English frontend installation is incomplete.');
  const weights =
    assets.bartWeights instanceof Float32Array
      ? assets.bartWeights
      : new Float32Array(assets.bartWeights);
  const manifest = assets.bartConfig;
  for (const tensor of Object.values(manifest.tensors)) {
    const count = tensor.shape.reduce((a, b) => a * b, 1);
    if (
      !Number.isSafeInteger(tensor.offset) ||
      tensor.offset < 0 ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      tensor.offset + count > weights.length
    ) {
      throw fail('the English fallback model installation is incomplete.');
    }
  }
  let tokenize: ReturnType<typeof createTokenizer> | undefined = createTokenizer(assets.tokenizer);
  let tag: ReturnType<typeof createTagger> | undefined = createTagger(assets.tagger);
  let bart: ReturnType<typeof createBart> | undefined = createBart(manifest, weights);
  let cmu: Record<string, string> | undefined = assets.cmu;
  let g2p: ReturnType<typeof createG2P> | undefined;
  const memo = new Map<string, string>();
  let fallbackUsed: KittenPreparedPhrase['fallback'] = [];
  let ignoredMarks: string[] = [];
  const config = manifest.config as { grapheme_chars?: string };
  if (typeof config.grapheme_chars !== 'string' || !config.grapheme_chars.startsWith('____'))
    throw fail('the English fallback alphabet is invalid.');
  const alphabet = new Set(Array.from(config.grapheme_chars).slice(4));
  const positionTensor = manifest.tensors['model.encoder.embed_positions.weight'];
  const maxWordLength = positionTensor?.shape[0] - 4;
  if (!Number.isSafeInteger(maxWordLength) || maxWordLength < 1)
    throw fail('the English fallback model has an invalid input limit.');

  function predict(word: string): string {
    const previous = memo.get(word);
    if (previous !== undefined) {
      memo.delete(word);
      memo.set(word, previous);
      return previous;
    }
    if (!bart) throw fail('the English frontend was unloaded.');
    let result = '';
    for (let start = 0; start < word.length; start += maxWordLength)
      result += bart(word.slice(start, start + maxWordLength));
    result = result.replaceAll('ɾ', 'T').replaceAll('ʔ', 't');
    if (!result)
      throw fail(
        `the English fallback could not pronounce “${word}”. No text was skipped.`,
        'UNSUPPORTED_TEXT',
      );
    memo.set(word, result);
    if (memo.size > 512) memo.delete(memo.keys().next().value!);
    return result;
  }
  function lookup(word: string): string | undefined {
    if (!cmu) throw fail('the English frontend was unloaded.');
    const key = word.toLowerCase();
    const direct = Object.hasOwn(cmu, key) ? cmu[key] : undefined;
    if (direct) return direct;
    if (key.endsWith("'s")) {
      const stem = Object.hasOwn(cmu, key.slice(0, -2)) ? cmu[key.slice(0, -2)] : undefined;
      if (stem)
        return (
          stem +
          ('ptkfθ'.includes(stem.slice(-1)) ? 's' : 'szʃʒʧʤ'.includes(stem.slice(-1)) ? 'ᵻz' : 'z')
        );
    }
  }
  function pronounceWord(word: string, sources: Set<string>): string {
    const found = lookup(word);
    if (found) {
      sources.add('CMUdict');
      return found;
    }
    if (word.includes('-'))
      return word
        .split('-')
        .filter(Boolean)
        .map((part) => pronounceWord(part, sources))
        .join(' ');
    sources.add('BART');
    return predict(word);
  }
  function fallback(text: string): string {
    const folded = Array.from(text, (c) => TRANSLIT[c] ?? c)
      .join('')
      .normalize('NFKD')
      .replace(/\p{M}/gu, '');
    const sources = new Set<string>();
    const pieces: string[] = [];
    let position = 0;
    while (position < folded.length) {
      const char = folded[position];
      if (/[0-9]/u.test(char)) {
        pieces.push(pronounceWord(DIGITS[+char], sources));
        position++;
        continue;
      }
      if (alphabet.has(char)) {
        const start = position;
        while (position < folded.length && alphabet.has(folded[position])) position++;
        const word = folded.slice(start, position).replace(/^['.-]+|['.-]+$/gu, '');
        if (word) pieces.push(pronounceWord(word, sources));
        continue;
      }
      // The official fallback reports these non-speech marks as skipped. They
      // are kept in the reader and disclosed here; every letter/number in the
      // same token must still acquire a real spoken span.
      if ('•®'.includes(char)) ignoredMarks.push(char);
      else if (!/\s/u.test(char))
        throw fail(
          `this English voice cannot pronounce “${text}”. No text was skipped.`,
          'UNSUPPORTED_TEXT',
        );
      position++;
    }
    const phones = pieces.filter(Boolean).join(' ');
    if (!phones && /[\p{L}\p{N}]/u.test(text))
      throw fail(
        `this English voice cannot pronounce “${text}”. No text was skipped.`,
        'UNSUPPORTED_TEXT',
      );
    fallbackUsed.push({ text, source: [...sources].sort().join('+') });
    return phones;
  }
  g2p = createG2P({
    lexicon: new Lexicon({ gold: assets.gold, silver: assets.silver, british: false }),
    fallback,
    unk: '',
  });

  async function prepare(
    text: string,
    vocab: Record<string, number>,
  ): Promise<KittenPreparedPhrase> {
    if (!tokenize || !tag || !g2p) throw fail('the English frontend was unloaded.');
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_SOURCE_LENGTH)
      throw fail('choose a non-empty passage below 8,000 characters.');
    if (
      new TextDecoder().decode(new TextEncoder().encode(text)) !== text ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)
    )
      throw fail('the source contains invalid text characters.');
    if (!vocab || typeof vocab !== 'object' || vocab[' '] !== 16 || vocab['…'] !== 10)
      throw fail('the Kitten vocabulary is invalid.');
    const words: SourceWord[] = Array.from(text.matchAll(/\S+/gu), (match) => ({
      start: match.index!,
      end: match.index! + match[0].length,
    }));
    if (words.length > 256) throw fail('the passage contains too many source words.');
    fallbackUsed = [];
    ignoredMarks = [];
    // Kitten's official normalizer replaces addresses with generic labels.
    // Reject those inputs before normalization so their actual content cannot
    // disappear from narration while the reader highlights the source.
    if (/https?:\/\/\S+|www\.\S+|\b[\w.+-]+@[\w-]+\.[\w.]+\b/u.test(text)) {
      throw fail(
        'this voice cannot read written web or email addresses yet. No text was skipped.',
        'UNSUPPORTED_TEXT',
      );
    }
    const normalized = normalizeKittenText(text);
    const input = tokenize(normalized.text) as Array<{ text: string; whitespace: string }>;
    if (input.map((t) => t.text + t.whitespace).join('') !== normalized.text)
      throw fail('the tokenizer did not preserve the normalized source. No text was skipped.');
    const tags = tag(input.map((t) => t.text));
    // Kitten normalizes em dash to a standalone hyphen. The JS tagger often
    // chooses HYPH instead of spaCy's contextual ':' punctuation tag. Keep a
    // standalone dash in Misaki's punctuation path; internal number/compound
    // hyphens must remain in its word path.
    const output = g2p(
      input.map((token, i) => ({
        ...token,
        tag:
          token.text === '-' &&
          (!i || input[i - 1].whitespace) &&
          (token.whitespace || i === input.length - 1)
            ? ':'
            : tags[i],
      })),
    ) as { phonemes: string; tokens: SpokenToken[] };
    if (output.tokens.map((t) => t.text + t.whitespace).join('') !== normalized.text)
      throw fail('the pronunciation tokens did not preserve the source. No text was skipped.');
    const phones: string[] = [];
    const groups: KittenPhonemeGroup[] = [];
    let cursor = 0;
    for (const token of output.tokens) {
      const end = cursor + token.text.length;
      const sequence = foldPhones(token.phonemes || '', vocab);
      const tokenStart = phones.length + 1;
      phones.push(...sequence);
      if (sequence.some((phone) => phone !== ' ')) {
        const starts = normalized.starts.slice(cursor, end);
        const ends = normalized.ends.slice(cursor, end);
        const sourceStart = Math.min(...starts);
        const sourceEnd = Math.max(...ends);
        const owned = words.filter((word) => word.start < sourceEnd && word.end > sourceStart);
        if (!owned.length) throw fail('a pronounced token has no source word.');
        const group: KittenPhonemeGroup = {
          charStart: owned[0].start,
          charEnd: owned.at(-1)!.end,
          tokenStart,
          tokenEnd: phones.length + 1,
        };
        // Contractions, hyphen parts and a number's spoken expansion can produce
        // several tokens owned by one source word. Join their actual token spans.
        // A transformation spanning multiple written words remains one honest
        // interval; never invent separate phoneme boundaries for those words.
        const previous = groups.at(-1);
        if (previous && group.charStart < previous.charEnd) {
          if (group.charStart < previous.charStart)
            throw fail('the spoken transformation reordered source words.');
          previous.charEnd = Math.max(previous.charEnd, group.charEnd);
          previous.tokenEnd = group.tokenEnd;
        } else groups.push(group);
      } else if (/[\p{L}\p{N}]/u.test(token.text) && token.phonemes == null) {
        throw fail(
          `this English voice cannot pronounce “${token.text}”. No text was skipped.`,
          'UNSUPPORTED_TEXT',
        );
      }
      if (token.whitespace) phones.push(' ');
      cursor = end + token.whitespace.length;
    }
    // The G2P joins with a separator after the final token; trim only that
    // unowned trailing space, exactly as the official phonemize function does.
    while (phones.at(-1) === ' ') phones.pop();
    if (!phones.length || !groups.length) throw fail('the source has no pronounceable words.');
    if (phones.length > MAX_PHONEMES)
      throw fail(
        `PHONEME_LIMIT: the phrase has ${phones.length} phonemes; the model accepts at most ${MAX_PHONEMES}. No text was truncated.`,
        'PHONEME_LIMIT',
      );
    const joined = foldPhones(output.phonemes, vocab).join('');
    if (phones.join('') !== joined)
      throw fail('the source spans do not reproduce the actual model pronunciation.');
    let groupIndex = 0;
    for (const match of text.matchAll(/[\p{L}\p{N}]/gu)) {
      while (groupIndex < groups.length && groups[groupIndex].charEnd <= match.index!) groupIndex++;
      if (!groups[groupIndex] || groups[groupIndex].charStart > match.index!)
        throw fail(
          'a source word has no spoken model-token span. No text was skipped.',
          'UNSUPPORTED_TEXT',
        );
    }
    return {
      ids: BigInt64Array.from([0, ...phones.map((phone) => vocab[phone]), 10, 0], (n) => BigInt(n)),
      groups,
      phonemes: phones.join(''),
      fallback: fallbackUsed.map((entry) => ({ ...entry })),
      ignoredMarks: [...new Set(ignoredMarks)],
    };
  }
  return {
    prepare,
    dispose() {
      tokenize = undefined;
      tag = undefined;
      g2p = undefined;
      bart = undefined;
      cmu = undefined;
      memo.clear();
      fallbackUsed = [];
      ignoredMarks = [];
    },
  };
}
