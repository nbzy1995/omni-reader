import { phonemize } from './vendor/kokoro-phonemize.js';
import type { WordTiming } from './types';

export interface PhonemeGroup {
  /** Half-open offsets in the original UTF-16 source string. */
  charStart: number;
  charEnd: number;
  /** Half-open offsets in the model input, including its leading BOS at index 0. */
  tokenStart: number;
  tokenEnd: number;
}

interface OwnedPhone {
  phone: string;
  owner: number;
}
const PROSODY = new Set(['ˈ', 'ˌ', 'ː']);
const VOWELS = new Set(Array.from('aeiouɑɐɒæɔəɚɛɜɪʊʌᵻ'));
const PUNCTUATION = new Set(Array.from(';:,.!?—…"()“”'));
const MAX_PHONEMES = 510;
const MAX_SOURCE_LENGTH = 8_000;
const MAX_REFERENCE_PHONES = 2_048;
const IMPOSSIBLE = 1_000_000;
const referenceCache = new Map<string, Promise<string>>();

function referencePhonemes(word: string, language: 'a' | 'b'): Promise<string> {
  const key = `${language}:${word}`;
  const cached = referenceCache.get(key);
  if (cached) {
    referenceCache.delete(key);
    referenceCache.set(key, cached);
    return cached;
  }
  const pending = phonemize(word, language).catch((error) => {
    referenceCache.delete(key);
    throw error;
  });
  referenceCache.set(key, pending);
  if (referenceCache.size > 1024) referenceCache.delete(referenceCache.keys().next().value!);
  return pending;
}

export class PhonemeAlignmentError extends Error {
  constructor(
    readonly code: 'PHONEME_ALIGNMENT' | 'PHONEME_LIMIT',
    detail: string,
  ) {
    super(
      `Cannot align this passage to Kokoro’s speech: ${detail} Try a shorter phrase or another voice engine.`,
    );
    this.name = 'PhonemeAlignmentError';
  }
}

function failure(
  detail: string,
  code: 'PHONEME_ALIGNMENT' | 'PHONEME_LIMIT' = 'PHONEME_ALIGNMENT',
): Error {
  return new PhonemeAlignmentError(code, detail);
}

function modelPhones(phonemes: string, vocab: Record<string, number>): string[] {
  const result: string[] = [];
  for (const phone of Array.from(phonemes)) {
    // Match the published tokenizer.json normalizer exactly: it removes all
    // characters outside vocab, including eSpeak's syllabic U+0329 and guillemets.
    // Alignment uses this same normalized sequence as inference, not raw IPA.
    if (!Object.prototype.hasOwnProperty.call(vocab, phone)) continue;
    const id = vocab[phone];
    if (!Number.isSafeInteger(id) || id <= 0 || id > 65_535)
      throw failure('the model vocabulary contains an invalid phoneme ID.');
    result.push(phone);
  }
  return result;
}

function deletionCost(phone: string): number {
  return phone === ' ' || PUNCTUATION.has(phone) ? 1 : 4;
}
function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  if (a === ' ' || b === ' ') return IMPOSSIBLE;
  if (PUNCTUATION.has(a) || PUNCTUATION.has(b))
    return PUNCTUATION.has(a) && PUNCTUATION.has(b) ? 2 : IMPOSSIBLE;
  if (VOWELS.has(a) && VOWELS.has(b)) return 2;
  if (((a === 't' || a === 'd') && b === 'ɾ') || ((b === 't' || b === 'd') && a === 'ɾ')) return 2;
  return 4;
}

/**
 * A bounded weighted Levenshtein alignment. Stress and vowel-length markers do
 * not affect word ownership; they remain unchanged in the actual model input.
 * We examine every minimum-cost path, not just one arbitrary traceback. If an
 * actual sound could belong to two source words, there is no trustworthy mapping.
 */
function alignOwners(reference: OwnedPhone[], actual: string[]): number[] {
  const n = reference.length;
  const m = actual.length;
  if (!n || n > MAX_REFERENCE_PHONES || !m || m > MAX_PHONEMES)
    throw failure('the phoneme alignment exceeds its size limit.');
  const width = m + 1;
  const forward = new Int32Array((n + 1) * width);
  const backward = new Int32Array((n + 1) * width);
  for (let i = 1; i <= n; i++)
    forward[i * width] = forward[(i - 1) * width] + deletionCost(reference[i - 1].phone);
  for (let j = 1; j <= m; j++) forward[j] = forward[j - 1] + deletionCost(actual[j - 1]);
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) {
      forward[i * width + j] = Math.min(
        forward[(i - 1) * width + j] + deletionCost(reference[i - 1].phone),
        forward[i * width + j - 1] + deletionCost(actual[j - 1]),
        forward[(i - 1) * width + j - 1] + substitutionCost(reference[i - 1].phone, actual[j - 1]),
      );
    }
  for (let i = n - 1; i >= 0; i--)
    backward[i * width + m] = backward[(i + 1) * width + m] + deletionCost(reference[i].phone);
  for (let j = m - 1; j >= 0; j--)
    backward[n * width + j] = backward[n * width + j + 1] + deletionCost(actual[j]);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      backward[i * width + j] = Math.min(
        backward[(i + 1) * width + j] + deletionCost(reference[i].phone),
        backward[i * width + j + 1] + deletionCost(actual[j]),
        backward[(i + 1) * width + j + 1] + substitutionCost(reference[i].phone, actual[j]),
      );
    }
  const optimum = forward[n * width + m];
  if (optimum > Math.max(8, Math.ceil(Math.max(n, m) * 0.8)))
    throw failure('whole-phrase pronunciation differs too much from its source-word references.');
  const owners = new Array<number>(m).fill(-2);
  const ambiguous = new Uint8Array(m);
  function addOwner(j: number, owner: number) {
    if (actual[j] === ' ') return;
    if (owner < 0) {
      ambiguous[j] = 1;
      return;
    }
    if (owners[j] === -2) owners[j] = owner;
    else if (owners[j] !== owner) ambiguous[j] = 1;
  }
  const leftOwner = new Int32Array(n + 1).fill(-1);
  const rightOwner = new Int32Array(n + 1).fill(-1);
  for (let i = 1; i <= n; i++)
    leftOwner[i] = reference[i - 1].phone === ' ' ? leftOwner[i - 1] : reference[i - 1].owner;
  for (let i = n - 1; i >= 0; i--)
    rightOwner[i] = reference[i].phone === ' ' ? rightOwner[i + 1] : reference[i].owner;
  for (let i = 0; i <= n; i++)
    for (let j = 0; j < m; j++) {
      const prefix = forward[i * width + j];
      if (prefix + backward[i * width + j] !== optimum || actual[j] === ' ') continue;
      if (
        i < n &&
        prefix +
          substitutionCost(reference[i].phone, actual[j]) +
          backward[(i + 1) * width + j + 1] ===
          optimum
      )
        addOwner(j, reference[i].owner);
      if (prefix + deletionCost(actual[j]) + backward[i * width + j + 1] === optimum) {
        const left = leftOwner[i];
        const right = rightOwner[i];
        // Insertion before/after an explicit source boundary belongs to that
        // boundary's left/right word. If deleting the boundary permits both,
        // both optimal states will be visited and the ownership is ambiguous.
        if (i < n && reference[i].phone === ' ' && reference[i].owner === -1) addOwner(j, left);
        else if (i > 0 && reference[i - 1].phone === ' ' && reference[i - 1].owner === -1)
          addOwner(j, right);
        else {
          if (left >= 0) addOwner(j, left);
          if (right >= 0) addOwner(j, right);
        }
      }
    }
  if (owners.some((owner, i) => actual[i] !== ' ' && (owner < 0 || ambiguous[i])))
    throw failure('a sound has more than one possible source-word boundary.');
  return owners;
}

/** Phonemize a complete phrase for natural connected speech; never concatenate isolated-word audio/input. */
export async function preparePhonemes(
  text: string,
  language: 'a' | 'b',
  vocab: Record<string, number>,
): Promise<{ ids: BigInt64Array; groups: PhonemeGroup[] }> {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_SOURCE_LENGTH)
    throw failure('choose a non-empty passage below 8,000 characters.');
  if (language !== 'a' && language !== 'b')
    throw failure('this browser voice currently supports American and British English.');
  if (!vocab || typeof vocab !== 'object' || vocab.$ !== 0 || vocab[' '] !== 16)
    throw failure('the Kokoro vocabulary is invalid.');
  if (
    new TextDecoder().decode(new TextEncoder().encode(text)) !== text ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)
  )
    throw failure('the source contains invalid text characters.');
  const words = Array.from(text.matchAll(/\S+/gu), (match) => ({
    text: match[0],
    start: match.index!,
    end: match.index! + match[0].length,
  }));
  if (words.length > 256) throw failure('the passage contains too many source words.');
  const phones = modelPhones(await phonemize(text, language), vocab);
  if (!phones.length) throw failure('the source has no pronounceable model tokens.');
  if (phones.length > MAX_PHONEMES)
    throw failure(
      `the phrase has ${phones.length} phonemes; the model accepts at most 510. No text was truncated.`,
      'PHONEME_LIMIT',
    );
  const ids = BigInt64Array.from([0, ...phones.map((phone) => vocab[phone]), 0], (value) =>
    BigInt(value),
  );
  if (words.length === 1)
    return {
      ids,
      groups: [
        {
          charStart: words[0].start,
          charEnd: words[0].end,
          tokenStart: 1,
          tokenEnd: phones.length + 1,
        },
      ],
    };

  // Reference calls establish ownership only. They do not replace the connected
  // pronunciation used in ids. eSpeak may fuse words ("out of", "I am"), reduce
  // vowels, expand numbers/currencies, or omit stress in the complete phrase.
  const isolated = await Promise.all(words.map((word) => referencePhonemes(word.text, language)));
  const reference: OwnedPhone[] = [];
  const spokenWords: typeof words = [];
  for (let i = 0; i < words.length; i++) {
    const wordPhones = modelPhones(isolated[i], vocab).filter((phone) => !PROSODY.has(phone));
    if (!wordPhones.some((phone) => phone !== ' ')) {
      // Bullets and fill-in lines are present in the exact source, but eSpeak
      // does not speak them. Give silent layout marks no fabricated timestamp.
      if (/^[\p{P}\p{S}]+$/u.test(words[i].text)) continue;
      throw failure(`source word ${i + 1} has no phonemes to align.`);
    }
    const owner = spokenWords.length;
    if (owner) reference.push({ phone: ' ', owner: -1 });
    spokenWords.push(words[i]);
    for (const phone of wordPhones) reference.push({ phone, owner });
  }
  const actualIndices: number[] = [];
  const actual: string[] = [];
  for (let i = 0; i < phones.length; i++)
    if (!PROSODY.has(phones[i])) {
      actualIndices.push(i);
      actual.push(phones[i]);
    }
  const canonicalOwners = alignOwners(reference, actual);
  const owners = new Int32Array(phones.length).fill(-1);
  for (let i = 0; i < actual.length; i++) owners[actualIndices[i]] = canonicalOwners[i];
  // A stress marker modifies the following sound; a length marker modifies the
  // preceding sound. Keep both markers' true duration frames inside that word.
  for (let i = 0; i < phones.length; i++) {
    if (phones[i] === 'ː') {
      let previous = i - 1;
      while (previous >= 0 && PROSODY.has(phones[previous])) previous--;
      if (previous < 0 || phones[previous] === ' ' || owners[previous] < 0)
        throw failure('a vowel-length marker has no source sound.');
      owners[i] = owners[previous];
    } else if (phones[i] === 'ˈ' || phones[i] === 'ˌ') {
      let next = i + 1;
      while (next < phones.length && PROSODY.has(phones[next])) next++;
      if (next >= phones.length || phones[next] === ' ' || owners[next] < 0)
        throw failure('a stress marker has no source sound.');
      owners[i] = owners[next];
    }
  }
  const groups = spokenWords.map((word) => ({
    charStart: word.start,
    charEnd: word.end,
    tokenStart: -1,
    tokenEnd: -1,
  }));
  let previousOwner = -1;
  for (let i = 0; i < phones.length; i++) {
    if (phones[i] === ' ') continue;
    const owner = owners[i];
    if (owner < 0 || owner < previousOwner || owner >= spokenWords.length)
      throw failure('source-word boundaries are not monotonic.');
    previousOwner = owner;
    if (groups[owner].tokenStart === -1) groups[owner].tokenStart = i + 1;
    groups[owner].tokenEnd = i + 2;
  }
  if (groups.some((group) => group.tokenStart < 1 || group.tokenEnd <= group.tokenStart))
    throw failure('at least one source word has no unique model-token span.');
  return { ids, groups };
}

/**
 * Model-derived timing, not acoustic forced alignment. This follows Kokoro's
 * KPipeline.join_timestamps: 600 samples per duration frame at 24 kHz, BOS -3
 * frame correction, and the midpoint of each actual inter-word space duration.
 * https://github.com/hexgrad/kokoro/blob/dfb907a02bba8152ca444717ca5d78747ccb4bec/kokoro/pipeline.py
 */
export function timingsFromDurations(
  groups: PhonemeGroup[],
  durations: ArrayLike<number>,
  audioDuration: number,
): WordTiming[] {
  if (
    !groups.length ||
    !Number.isFinite(audioDuration) ||
    audioDuration <= 0 ||
    !Number.isInteger(durations.length) ||
    durations.length < 3 ||
    durations.length > MAX_PHONEMES + 2
  )
    throw failure('the model returned invalid audio duration metadata.');
  const frames = Array.from(durations);
  if (frames.some((value) => !Number.isSafeInteger(value) || value < 0))
    throw failure('the model returned invalid phoneme frame counts.');
  if (groups[0].tokenStart !== 1 || groups.at(-1)!.tokenEnd !== frames.length - 1)
    throw failure('the model duration count does not match the prepared phrase.');
  const prefix = new Float64Array(frames.length + 1);
  prefix[1] = Math.max(0, frames[0] - 3);
  for (let i = 1; i < frames.length; i++) prefix[i + 1] = prefix[i] + frames[i];
  let previousCharEnd = 0;
  let previousTokenEnd = 1;
  for (const group of groups) {
    if (
      ![group.charStart, group.charEnd, group.tokenStart, group.tokenEnd].every(
        Number.isSafeInteger,
      ) ||
      group.charStart < previousCharEnd ||
      group.charEnd <= group.charStart ||
      group.tokenStart < previousTokenEnd ||
      group.tokenEnd <= group.tokenStart ||
      group.tokenEnd >= frames.length
    )
      throw failure('the source-to-phoneme groups are invalid.');
    previousCharEnd = group.charEnd;
    previousTokenEnd = group.tokenEnd;
  }
  return groups.map((group, i) => {
    const previousEnd = i ? groups[i - 1].tokenEnd : group.tokenStart;
    const nextStart = i + 1 < groups.length ? groups[i + 1].tokenStart : group.tokenEnd;
    const precedingSpaceFrames = prefix[group.tokenStart] - prefix[previousEnd];
    const followingSpaceFrames = prefix[nextStart] - prefix[group.tokenEnd];
    const start = (prefix[group.tokenStart] - precedingSpaceFrames / 2) / 40;
    const end = (prefix[group.tokenEnd] + followingSpaceFrames / 2) / 40;
    if (end <= start || start < 0 || end > audioDuration + 1 / 24_000)
      throw failure('the predicted word frames do not fit the generated audio.');
    return { charStart: group.charStart, charEnd: group.charEnd, start, end };
  });
}
