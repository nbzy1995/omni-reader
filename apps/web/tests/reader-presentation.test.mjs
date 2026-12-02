import { strict as assert } from 'node:assert';
import test from 'node:test';
import { indexDocument } from '../lib/reader/documents.ts';
import {
  buildPages,
  pageForWord,
  readingAnchor,
  isSectionStart,
  blockPageSlice,
  pageForUnindexedBlock,
  sourceTitleBlock,
} from '../lib/reader/presentation.ts';
import {
  readReaderPreferences,
  READER_PREFERENCES_KEY,
  DEFAULT_READER_PREFERENCES,
} from '../lib/reader/preferences.ts';
import { newPageGesture, pageWheelGesture } from '../lib/reader/page-gestures.ts';

const book = (format = 'epub') => ({
  id: 'public-presentation-regression',
  title: 'Pagination fixture',
  author: '',
  format,
  importedAt: 0,
  warnings: [],
  sections: [
    {
      id: 'one',
      title: 'First section',
      blocks: [
        { id: 'h1', kind: 'heading', text: 'First section' },
        {
          id: 'p1',
          kind: 'paragraph',
          text: '  “One,”  said Alice.\n\nTwo?  Three!\tFour—and five.\n',
        },
        { id: 'p2', kind: 'paragraph', text: '中文，保留标点。日本語も。' },
        { id: 'image', kind: 'image', text: '', alt: 'A figure' },
        { id: 'p3', kind: 'quote', text: 'Six seven eight nine ten.\n' },
      ],
    },
    { id: 'empty', title: 'Illustration', blocks: [{ id: 'image2', kind: 'image', text: '' }] },
    {
      id: 'last',
      title: 'Final section',
      blocks: [
        { id: 'p4', kind: 'paragraph', text: 'Eleven twelve. Thirteen fourteen fifteen sixteen.' },
      ],
    },
  ],
});

test('repagination partitions every source word once and reconstructs exact block text including split punctuation/whitespace', () => {
  for (const format of ['epub', 'pdf']) {
    const doc = book(format);
    const index = indexDocument(doc);
    const original = structuredClone(index);
    for (const budget of [1, 2, 3, 5, 7, 13, 35, 270, 0, NaN, Infinity]) {
      const pages = buildPages(doc, index, budget);
      assert.deepEqual(
        pages.flatMap((page) => index.words.slice(page.start, page.end).map((word) => word.index)),
        index.words.map((word) => word.index),
      );
      doc.sections.forEach((section, si) =>
        section.blocks.forEach((block, bi) => {
          const all = index.blockWords[`${si}:${bi}`];
          if (!all.length) return;
          const fragments = pages
            .filter((page) => page.section === si)
            .map((page) => blockPageSlice(block, all, page))
            .filter(Boolean);
          assert.equal(
            fragments.map((part) => block.text.slice(part.start, part.end)).join(''),
            block.text,
            `${format}, budget ${budget}, ${block.id}`,
          );
          for (const fragment of fragments)
            for (const word of fragment.words)
              assert.equal(block.text.slice(word.start, word.end), word.text);
        }),
      );
      assert.deepEqual(index, original, 'presentation must never mutate source coordinates');
    }
  }
});

test('only true section starts receive a full title, including multi-page PDF sections', () => {
  for (const format of ['epub', 'pdf']) {
    const doc = book(format);
    const index = indexDocument(doc);
    const pages = buildPages(doc, index, 3);
    assert.ok(pages.filter((page) => page.section === 0).length > 2);
    assert.deepEqual(
      pages.filter((page) => isSectionStart(page, index)).map((page) => page.section),
      [0, 1, 2],
    );
    assert.equal(
      sourceTitleBlock(doc, 0),
      0,
      'an indexed source heading supplies the title without an extra synthetic duplicate',
    );
    assert.equal(sourceTitleBlock(doc, 2), undefined);
    doc.sections[0].title = 'An abbreviated outline label';
    assert.equal(
      sourceTitleBlock(doc, 0),
      0,
      'retain the full source heading instead of repeating an abbreviated navigation label',
    );
  }
});

test('a visible selected word or manual continuation survives font/pane reflow rather than resetting to section start', () => {
  const doc = book();
  const index = indexDocument(doc);
  const before = buildPages(doc, index, 3);
  const continuation = before.filter((page) => page.section === 0)[2];
  const selected = continuation.start + 1;
  for (const current of [selected, index.words.length - 1]) {
    const anchor = readingAnchor(continuation, current);
    const after = buildPages(doc, index, 5);
    const page = after[pageForWord(after, anchor.word, anchor.section)];
    assert.ok(anchor.word >= page.start && anchor.word < page.end);
    assert.equal(anchor.word, current === selected ? selected : continuation.start);
  }
  const empty = before.find((page) => page.section === 1);
  const after = buildPages(doc, index, 7);
  assert.equal(
    after[pageForWord(after, empty.start, empty.section)].section,
    1,
    'empty sections share word offsets but retain their section anchor',
  );
});

test('images and unindexed blocks have one stable page owner without borrowing an adjacent section', () => {
  const doc = book();
  const index = indexDocument(doc);
  const pages = buildPages(doc, index, 2);
  const imagePage = pageForUnindexedBlock(pages, index, 0, 3, doc.sections[0].blocks.length);
  assert.equal(pages[imagePage].section, 0);
  assert.equal(imagePage, pageForWord(pages, index.blockWords['0:4'][0].index));
  const emptyPage = pageForUnindexedBlock(pages, index, 1, 0, 1);
  assert.equal(pages[emptyPage].section, 1);
});

const settingsStore = (value, legacy = null) => ({
  getItem: (key) =>
    key === READER_PREFERENCES_KEY ? value : key === 'cadence:font' ? legacy : null,
});
test('reader preferences migrate legacy size and persist independent panes/font without touching existing stores', () => {
  assert.equal(readReaderPreferences(settingsStore(null, '27')).fontSize, 27);
  const value = {
    ...DEFAULT_READER_PREFERENCES,
    fontSize: 24,
    fontFamily: 'palatino',
    libraryWidth: 333,
    voiceWidth: 375,
    libraryHeight: 170,
    contentsHeight: 420,
    savedHeight: 222,
    collapsed: { library: true, contents: false, saved: false },
    sidebarHidden: true,
    voiceHidden: true,
  };
  assert.deepEqual(readReaderPreferences(settingsStore(JSON.stringify(value))), value);
});

test('corrupt or out-of-bounds appearance settings cannot break reflow or produce tiny panes', () => {
  assert.deepEqual(readReaderPreferences(settingsStore('{')), DEFAULT_READER_PREFERENCES);
  const result = readReaderPreferences(
    settingsStore(
      JSON.stringify({
        fontSize: 0,
        libraryWidth: 9,
        voiceWidth: 9000,
        fontFamily: '<script>',
        collapsed: { library: 'yes', saved: false },
      }),
    ),
  );
  assert.equal(result.fontSize, 14);
  assert.equal(result.libraryWidth, 220);
  assert.equal(result.voiceWidth, 440);
  assert.equal(result.fontFamily, 'georgia');
  assert.deepEqual(result.collapsed, { library: false, contents: false, saved: false });
});

const wheel = (state, at, deltaX, extras = {}) =>
  pageWheelGesture(state, { deltaX, deltaY: 0, deltaMode: 0, at, ...extras });
test('horizontal trackpad gesture turns once, ignores inertial tail, and accepts the next gesture', () => {
  let state = newPageGesture();
  const turns = [];
  for (const [at, x] of [
    [0, 25],
    [20, 35],
    [40, 40],
    [80, 25],
    [120, 15],
    [180, 8],
    [500, -80],
  ]) {
    const result = wheel(state, at, x);
    state = result.state;
    assert.equal(result.consume, true);
    if (result.turn) turns.push(result.turn);
  }
  assert.deepEqual(turns, [1, -1]);
});
test('page gestures leave text selection, browser pinch, interactive targets and vertical scroll untouched', () => {
  for (const extras of [
    { selecting: true },
    { ctrlKey: true },
    { shiftKey: true },
    { interactive: true },
    { deltaY: 100 },
    { deltaX: 0 },
  ]) {
    const result = wheel(newPageGesture(), 0, 100, extras);
    assert.equal(result.consume, false);
    assert.equal(result.turn, 0);
  }
  assert.equal(
    wheel(newPageGesture(), 0, 5, { deltaMode: 1 }).turn,
    1,
    'horizontal mouse wheels can report line deltas',
  );
});
