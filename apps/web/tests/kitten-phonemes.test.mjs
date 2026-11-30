import { strict as assert } from 'node:assert';
import { test, after } from 'node:test';
import { readFile, access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createKittenFrontend, KittenFrontendError } from '../lib/reader/kitten-phonemes.ts';
import { normalizeKittenText } from '../lib/reader/kitten-normalize.ts';
import { validateKittenPhrase } from '../lib/reader/kitten-engine.ts';

// Expected spoken forms are from the official pinned Python tts_norm.py, run
// directly in a separate Python environment. This is not an audio quality test.
const normalization = [
  ['It cost $5.99 at the store.', 'It cost five dollars and ninety-nine cents at the store.'],
  ['Dr. Smith lives on St. Paul St.', 'Doctor Smith lives on Saint Paul Street.'],
  [
    'The meeting is at 3:45pm on 2026-10-13.',
    'The meeting is at three forty-five PM on October thirteenth, twenty twenty-six.',
  ],
  [
    "NASA's budget rose 12% to $24.5B.",
    "NASA's budget rose twelve percent to twenty-four point five billion dollars.",
  ],
  ['Chapter IV, section 3b.', 'Chapter four, section 3b.'],
  ['Call 555-0123 ext. 42.', 'Call five five five, zero one two, three extension forty-two.'],
  ['He ran 5km in 22min.', 'He ran five kilometres in twenty-two minutes.'],
  ['The temperature is -3°C today.', 'The temperature is minus three degrees Celsius today.'],
  ['e.g. apples, i.e. fruit, etc.', 'for example, apples, that is, fruit, etcetera'],
  [
    'She owns 1,234 books & 7 cats.',
    'She owns one thousand, two hundred and thirty-four books and seven cats.',
  ],
  ['Flight AA1234 departs from JFK at 07:05.', 'Flight AA1234 departs from JFK at seven oh five.'],
  [
    'Version 2.0.1 fixes 3/4 of the bugs.',
    'Version two point zero point one fixes three quarters of the bugs.',
  ],
  [
    'Revenue grew 150% to $1.2B in Q3 2025.',
    'Revenue grew one hundred and fifty percent to one point two billion dollars in Q3 twenty twenty-five.',
  ],
  [
    'Mix 250ml water with 1.5kg flour at 180°C.',
    'Mix two hundred and fifty millilitres water with one point five kilograms flour at one hundred and eighty degrees Celsius.',
  ],
  ['Visit https://example.com or email a@b.com.', 'Visit link or email email address.'],
  [
    'The 3rd of May, 1999 — see pages 10-15.',
    'The third of May, nineteen ninety-nine - see pages ten to fifteen.',
  ],
];

test('Kitten normalization matches all sixteen official example outputs', () => {
  for (const [source, expected] of normalization)
    assert.equal(normalizeKittenText(source).text, expected, source);
});

test('Normalization retains valid original UTF-16 intervals through expansions and whitespace changes', () => {
  for (const source of [
    ...normalization.map(([source]) => source),
    '  “Café\u0301”,\n\t$1.50 and 5 km.  ',
  ]) {
    const mapped = normalizeKittenText(source);
    assert.equal(mapped.starts.length, mapped.text.length);
    assert.equal(mapped.ends.length, mapped.text.length);
    for (let i = 0; i < mapped.text.length; i++) {
      assert.ok(Number.isSafeInteger(mapped.starts[i]) && mapped.starts[i] >= 0);
      assert.ok(mapped.ends[i] > mapped.starts[i] && mapped.ends[i] <= source.length);
    }
  }
  const source = 'One\n\n$5.99\tbook.';
  const mapped = normalizeKittenText(source);
  const expanded = mapped.text.indexOf('five dollars');
  assert.equal(mapped.starts[expanded], source.indexOf('$5.99'));
  assert.equal(mapped.ends[expanded], source.indexOf('$5.99') + 5);
  assert.equal(mapped.starts[mapped.text.indexOf('book')], source.indexOf('book'));
});

const folder = resolve(process.env.CADENCE_KITTEN_FRONTEND_DIR || 'public/models/kitten-pico');
const modelFolder = resolve(process.env.CADENCE_KITTEN_MODEL_DIR || folder);
let available = true;
try {
  await access(resolve(folder, 'us_gold.json'));
  await access(resolve(folder, 'bart-us.bin'));
} catch {
  available = false;
}
const modelOptions = {
  skip: available
    ? false
    : 'Run scripts/fetch-browser-voices.py to verify/download the Kitten frontend assets.',
};
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
let assets, vocab, frontend;
if (available) {
  const raw = await readFile(resolve(folder, 'bart-us.bin'));
  assets = {
    gold: await json(resolve(folder, 'us_gold.json')),
    silver: await json(resolve(folder, 'us_silver.json')),
    tokenizer: await json(resolve(folder, 'spacy-tokenizer.json')),
    tagger: await json(resolve(folder, 'tagger.json')),
    cmu: await json(resolve(folder, 'cmu_misaki_us.json')),
    bartConfig: await json(resolve(folder, 'bart-us.json')),
    bartWeights: new Float32Array(
      raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    ),
  };
  vocab = await json(resolve(modelFolder, 'vocab.json'));
  frontend = createKittenFrontend(assets);
}
after(() => frontend?.dispose());

function verifySource(text, result) {
  validateKittenPhrase(text, result, vocab);
  assert.deepEqual(
    Array.from(result.ids.slice(1, -2), Number),
    Array.from(result.phonemes, (p) => vocab[p]),
  );
  assert.equal(result.ids[0], BigInt(0));
  assert.equal(result.ids.at(-2), BigInt(10));
  assert.equal(result.ids.at(-1), BigInt(0));
  for (const group of result.groups) {
    assert.ok(text.slice(group.charStart, group.charEnd).trim());
    assert.ok(group.tokenEnd > group.tokenStart);
  }
}

test(
  'Actual lexicon/CMU/BART frontend matches seven independently generated official Python fixtures',
  modelOptions,
  async () => {
    const fixtures = await json(new URL('./fixtures/kitten-official-public.json', import.meta.url));
    // The eighth fixture exercises a documented POS approximation below. Do not
    // claim complete spaCy parity merely because the other paths match.
    for (const fixture of fixtures.filter((fixture) => !fixture.text.includes('Ph.D.'))) {
      const output = await frontend.prepare(fixture.text, vocab);
      assert.equal(output.phonemes, fixture.phonemes, fixture.text);
      verifySource(fixture.text, output);
    }
  },
);

test(
  'CMU is used ahead of BART, unknown names use the actual BART and no letter is silently omitted',
  modelOptions,
  async () => {
    const text = 'Kevin and Zoobazquix read this book.';
    const output = await frontend.prepare(text, vocab);
    verifySource(text, output);
    assert.ok(output.fallback.some((item) => item.text === 'Kevin' && item.source === 'CMUdict'));
    assert.ok(output.fallback.some((item) => item.text === 'Zoobazquix' && item.source === 'BART'));
    assert.equal(output.groups.length, 6);
    assert.equal(output.groups.map((g) => text.slice(g.charStart, g.charEnd)).join(' '), text);
  },
);

test(
  'Source words stay distinct through contractions, punctuation, hyphens, repeated words and NBSPs',
  modelOptions,
  async () => {
    const text = '  “Don’t”\n\nrepeat\u00a0repeat; obsessive-compulsive disorder (OCD).  ';
    const output = await frontend.prepare(text, vocab);
    verifySource(text, output);
    assert.deepEqual(
      output.groups.map((g) => text.slice(g.charStart, g.charEnd)),
      text.match(/\S+/gu),
    );
  },
);

test(
  'Number and abbreviation expansions highlight the written source word rather than invented spoken words',
  modelOptions,
  async () => {
    const text = 'Dr. Smith paid $5.99 at 3:45pm.';
    const output = await frontend.prepare(text, vocab);
    verifySource(text, output);
    assert.deepEqual(
      output.groups.map((g) => text.slice(g.charStart, g.charEnd)),
      text.match(/\S+/gu),
    );
    const money = output.groups.find((g) => text.slice(g.charStart, g.charEnd) === '$5.99');
    assert.ok(money.tokenEnd - money.tokenStart > 20);
  },
);

test(
  'Whitespace special cases cannot merge Ph. D. and corrupt subsequent offsets',
  modelOptions,
  async () => {
    const text = 'Foa, Ph.D., received a prize.';
    const output = await frontend.prepare(text, vocab);
    verifySource(text, output);
    assert.deepEqual(
      output.groups.map((g) => text.slice(g.charStart, g.charEnd)),
      text.match(/\S+/gu),
    );
    // spaCy tags the attached period NNP in this context; the JS tagger tags it
    // punctuation. This extra pause is a known pronunciation/prosody difference,
    // independent of the source boundary bug that this regression checks.
    assert.equal(output.phonemes, 'fˈOə, fˌi. dˈi, ɹəsˈivd ɐ pɹˈIz.');
  },
);

test(
  'Non-speaking bullets and registered marks are disclosed while their adjacent words retain real phonemes',
  modelOptions,
  async () => {
    const text = 'Paul • Kevin uses Anafranil®.';
    const output = await frontend.prepare(text, vocab);
    verifySource(text, output);
    assert.deepEqual([...output.ignoredMarks].sort(), ['®', '•'].sort());
    assert.ok(output.groups.some((g) => text.slice(g.charStart, g.charEnd) === 'Anafranil®.'));
    assert.ok(!output.groups.some((g) => text.slice(g.charStart, g.charEnd) === '•'));
  },
);

test(
  'Written URLs and emails stop before generic placeholder speech can be generated',
  modelOptions,
  async () => {
    const sources = [
      'Visit https://example.com or email a@b.com.',
      'Read http://example.org/chapter?part=2 now.',
      'Open www.example.org/books.',
      'Write to first.last+book@example-domain.org today.',
    ];
    let submittedToModel = 0;
    for (const source of sources) {
      // The upstream normalization parity remains intact, but those lossy forms
      // must never leave our frontend as model input.
      assert.match(normalizeKittenText(source).text, /(?:link|email address)/u);
      await assert.rejects(
        (async () => {
          await frontend.prepare(source, vocab);
          submittedToModel++;
        })(),
        (error) =>
          error instanceof KittenFrontendError &&
          error.code === 'UNSUPPORTED_TEXT' &&
          /cannot read written web or email addresses yet/u.test(error.message) &&
          /No text was skipped/u.test(error.message),
      );
    }
    assert.equal(submittedToModel, 0);
    const ordinary = 'Follow the link and write an email address.';
    const prepared = await frontend.prepare(ordinary, vocab);
    verifySource(ordinary, prepared);
    assert.deepEqual(
      prepared.groups.map((g) => ordinary.slice(g.charStart, g.charEnd)),
      ordinary.match(/\S+/gu),
    );
  },
);

test(
  'Unsupported scripts and emoji fail explicitly instead of being silently removed',
  modelOptions,
  async () => {
    for (const text of ['Hello 世界.', 'Hello 😀 world.'])
      await assert.rejects(
        frontend.prepare(text, vocab),
        (error) =>
          error instanceof KittenFrontendError && /No text was skipped/u.test(error.message),
      );
  },
);

test(
  'The 350-phoneme model limit rejects the complete phrase without truncating it',
  modelOptions,
  async () => {
    await assert.rejects(
      frontend.prepare('extraordinary '.repeat(40), vocab),
      (error) => error.code === 'PHONEME_LIMIT',
    );
    const text = 'A short phrase remains readable.';
    verifySource(text, await frontend.prepare(text, vocab));
  },
);

test('Invalid vocabulary and detached/short fallback data are rejected', modelOptions, async () => {
  await assert.rejects(frontend.prepare('Hello.', { ...vocab, ' ': 0 }), /vocabulary/u);
  assert.throws(
    () => createKittenFrontend({ ...assets, bartWeights: new Float32Array(1) }),
    /incomplete/u,
  );
});

test(
  'Disposing releases the frontend and prevents accidental use of a previous model',
  modelOptions,
  async () => {
    const isolated = createKittenFrontend(assets);
    isolated.dispose();
    await assert.rejects(isolated.prepare('Hello.', vocab), /unloaded/u);
  },
);

test(
  'Optional external EPUB: supported passages retain full source coverage and written addresses stop explicitly',
  {
    skip:
      available && process.env.CADENCE_EPUB_PATH
        ? false
        : 'Set CADENCE_EPUB_PATH to an EPUB file for full-source coverage.',
  },
  async (t) => {
    const { JSDOM } = await import('jsdom');
    globalThis.DOMParser = new JSDOM('').window.DOMParser;
    const { importEPUB, indexDocument, getTextRange } = await import('../lib/reader/documents.ts');
    const name = 'external.epub';
    const raw = await readFile(process.env.CADENCE_EPUB_PATH);
    const doc = await importEPUB(
      raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
      name,
    );
    const index = indexDocument(doc);
    // Independent expected forms from the pinned official tts_norm.py rules.
    // Do not import the application's address guard or accept arbitrary
    // UNSUPPORTED_TEXT failures as an excuse to omit a passage from coverage.
    const officialAddressSpans = (text) =>
      [
        ...text.matchAll(/https?:\/\/\S+|www\.\S+/gu),
        ...text.matchAll(/\b[\w.+-]+@[\w-]+\.[\w.]+\b/gu),
      ].map((match) => ({ start: match.index, end: match.index + match[0].length }));
    const outcomes = new Uint8Array(index.words.length); // 1: covered, 2: rejected address
    const counts = {
      indexedWords: index.words.length,
      acceptedWords: 0,
      acceptedPassages: 0,
      spokenGroups: 0,
      combinedGroups: 0,
      phonemeLimitSplits: 0,
      rejectedSourcePassages: 0,
      rejectedPassageWords: 0,
      rejectedAddressWords: 0,
    };
    async function check(start, end) {
      const { text, wordOffsets } = getTextRange(doc, index, start, end);
      const addressSpans = officialAddressSpans(text);
      if (addressSpans.length) {
        await assert.rejects(
          frontend.prepare(text, vocab),
          (error) =>
            error instanceof KittenFrontendError &&
            error.code === 'UNSUPPORTED_TEXT' &&
            /cannot read written web or email addresses yet/u.test(error.message) &&
            /No text was skipped/u.test(error.message),
        );
        counts.rejectedSourcePassages++;
        counts.rejectedPassageWords += end - start;
        const rejectedWords = wordOffsets.filter((word) =>
          addressSpans.some((span) => span.start < word.end && span.end > word.start),
        );
        assert.ok(
          rejectedWords.length > 0,
          'Every rejected passage must contain independently matched address source words.',
        );
        let cursor = start;
        for (const word of rejectedWords) {
          // Audit all supported words around the rejected address as well. This
          // is test-only partitioning, not runtime skipping or replacement audio.
          if (cursor < word.index) await check(cursor, word.index);
          assert.equal(outcomes[word.index], 0, 'A source word was counted twice.');
          outcomes[word.index] = 2;
          counts.rejectedAddressWords++;
          cursor = word.index + 1;
        }
        if (cursor < end) await check(cursor, end);
        return;
      }
      try {
        const prepared = await frontend.prepare(text, vocab);
        verifySource(text, prepared);
        for (let word = start; word < end; word++) {
          assert.equal(outcomes[word], 0, 'A source word was counted twice.');
          outcomes[word] = 1;
        }
        counts.acceptedWords += end - start;
        counts.acceptedPassages++;
        counts.spokenGroups += prepared.groups.length;
        counts.combinedGroups += prepared.groups.filter(
          (group) => (text.slice(group.charStart, group.charEnd).match(/\S+/gu) || []).length > 1,
        ).length;
      } catch (error) {
        // A different unsupported text error must still fail the complete test.
        if (error.code !== 'PHONEME_LIMIT' || end - start <= 1) throw error;
        counts.phonemeLimitSplits++;
        const middle = start + Math.floor((end - start) / 2);
        await check(start, middle);
        await check(middle, end);
      }
    }
    for (let start = 0; start < index.words.length; start += 24)
      await check(start, Math.min(start + 24, index.words.length));
    assert.equal(counts.acceptedWords + counts.rejectedAddressWords, index.words.length);
    assert.equal(
      outcomes.filter((outcome) => outcome === 0).length,
      0,
      'Every indexed source word must be accounted for.',
    );
    assert.equal(outcomes.filter((outcome) => outcome === 1).length, counts.acceptedWords);
    assert.equal(outcomes.filter((outcome) => outcome === 2).length, counts.rejectedAddressWords);
    // Aggregate evidence only: never log the private book's source or addresses.
    t.diagnostic(`External EPUB Kitten frontend coverage: ${JSON.stringify(counts)}`);
  },
);
