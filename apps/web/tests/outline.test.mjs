import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { zipSync, strToU8 } from 'fflate';
import { JSDOM } from 'jsdom';
import { DOMMatrix, Path2D, ImageData } from '@napi-rs/canvas';

const dom = new JSDOM('<!doctype html><html><body></body></html>');
Object.assign(globalThis, { DOMParser: dom.window.DOMParser, DOMMatrix, Path2D, ImageData });
globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const { importEPUB, importPDF, importFile, indexDocument, getTextRange } =
  await import('../lib/reader/documents.ts');
const { getReadingUnits, readingUnitAt } = await import('../lib/reader/outline.ts');

const bytes = (value) => value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
function epub({ body, ncx = '', nav = '', extraSpine = '' }) {
  return bytes(
    zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(
        '<container><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
      'OPS/book.opf': strToU8(
        `<package><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Outline fixture</dc:title></metadata><manifest><item id="one" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="two" href="continued.xhtml" media-type="application/xhtml+xml"/>${ncx ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : ''}${nav ? '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>' : ''}</manifest><spine><itemref idref="one"/>${extraSpine ? '<itemref idref="two"/>' : ''}</spine></package>`,
      ),
      'OPS/chapter.xhtml': strToU8(`<html><body>${body}</body></html>`),
      'OPS/continued.xhtml': strToU8(`<html><body>${extraSpine}</body></html>`),
      ...(ncx ? { 'OPS/toc.ncx': strToU8(`<ncx><navMap>${ncx}</navMap></ncx>`) } : {}),
      ...(nav ? { 'OPS/nav.xhtml': strToU8(`<html><body>${nav}</body></html>`) } : {}),
    }),
  );
}
function assertPartition(document, index, units) {
  assert.equal(units[0].start, 0);
  assert.equal(units.at(-1).end, index.words.length);
  for (let i = 0; i < units.length; i++) {
    assert.ok(units[i].end > units[i].start);
    if (i) assert.equal(units[i - 1].end, units[i].start);
    const range = getTextRange(document, index, units[i].start, units[i].end);
    for (const word of range.wordOffsets)
      assert.equal(range.text.slice(word.start, word.end), index.words[word.index].text);
  }
  assert.deepEqual(
    units.flatMap((unit) => index.words.slice(unit.start, unit.end).map((word) => word.index)),
    index.words.map((word) => word.index),
  );
}
const point = (title, src, children = '') =>
  `<navPoint><navLabel><text>${title}</text></navLabel><content src="${src}"/>${children}</navPoint>`;

test('Nested NCX fragment targets partition one spine item at exact block and inline source offsets', async () => {
  const document = await importEPUB(
    epub({
      body: '<h1 id="chapter">Chapter title</h1><p>Opening text remains.</p><h2 id="one">Section one</h2><p>First words. <span id="middle">Middle,  exact words.</span></p><h2 id="two">Section two</h2><p>Final paragraph.</p>',
      ncx: point(
        'Chapter',
        'chapter.xhtml#chapter',
        point('One', 'chapter.xhtml#one', point('Middle', 'chapter.xhtml#middle')) +
          point('Two', 'chapter.xhtml#two'),
      ),
    }),
  );
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.equal(document.sections.length, 1, 'physical reader layout is unchanged');
  assert.deepEqual(
    units.map((unit) => unit.title),
    ['Chapter', 'One', 'Middle', 'Two'],
  );
  assert.deepEqual(
    units.map((unit) => unit.depth),
    [0, 1, 2, 1],
  );
  const middle = units[2];
  assert.equal(index.words[middle.start].text, 'Middle,');
  assert.equal(
    getTextRange(document, index, middle.start, middle.end).text,
    'Middle,  exact words.',
  );
  assertPartition(document, index, units);
});

test('EPUB3 navigation prefers deepest shared destination and excludes its page-list', async () => {
  const document = await importEPUB(
    epub({
      body: '<h1 id="start">Chapter title</h1><h2 id="one">Section one</h2><p>First text.</p><h2 id="two words">Section two</h2><p>Second text.</p>',
      ncx: point('Old NCX label', 'chapter.xhtml'),
      nav: '<nav epub:type="page-list"><ol><li><a href="chapter.xhtml#start">Page 1</a></li></ol></nav><nav epub:type="toc"><ol><li><a href="chapter.xhtml#start">Chapter</a><ol><li><a href="chapter.xhtml#one">One</a></li><li><a href="chapter.xhtml#two%20words">Two</a></li></ol></li></ol></nav>',
    }),
  );
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.deepEqual(
    units.map((unit) => unit.title),
    ['One', 'Two'],
  );
  assert.equal(
    units[0].start,
    0,
    'parent heading is carried into first child rather than becoming a tiny unit',
  );
  assertPartition(document, index, units);
});

test('Unresolvable EPUB fragments do not silently become spine/page unit boundaries', async () => {
  const document = await importEPUB(
    epub({
      body: '<p>First file contains ordinary continuing prose.</p>',
      extraSpine: '<p>Second file continues the same prose.</p>',
      ncx:
        point('Missing target', 'chapter.xhtml#missing') +
        point('Another missing target', 'continued.xhtml#missing'),
    }),
  );
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.equal(document.sections.length, 2);
  assert.equal(units.length, 1);
  assert.equal(units[0].title, document.title);
  assertPartition(document, index, units);
});

test('Semantic headings form article sections; bold labels and ordinary paragraphs do not', async () => {
  const document = await importFile(
    new File(
      [
        '<html><head><title>Article title</title></head><body><h1>Article title</h1><p>Opening content.</p><h2>First section</h2><p><strong>A bold label</strong> continues this section.</p><p>Another ordinary paragraph.</p><h2>Second section</h2><p>Last content.</p></body></html>',
      ],
      'article.html',
      { type: 'text/html' },
    ),
  );
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.deepEqual(
    units.map((unit) => unit.title),
    ['Article title', 'First section', 'Second section'],
  );
  assert.equal(units.length, 3);
  assertPartition(document, index, units);
});

function pdfFixture(withOutline) {
  const stream = (lines) =>
    lines.map(([y, text]) => `BT /F1 12 Tf 40 ${y} Td (${text}) Tj ET`).join('\n');
  const contents = [
    stream([
      [760, 'Section one'],
      [730, 'First unit beginning.'],
      [400, 'Section two'],
      [370, 'Second unit beginning.'],
    ]),
    stream([[760, 'Second unit continues on this physical page.']]),
    stream([
      [760, 'Section three'],
      [730, 'Third unit ending.'],
    ]),
  ];
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${withOutline ? '/Outlines 3 0 R' : ''} >>`,
    '<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>',
    '<< /Type /Outlines /First 10 0 R /Last 13 0 R /Count 4 >>',
    ...contents.flatMap((content, i) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 14 0 R >> >> /Contents ${5 + 2 * i} 0 R >>`,
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    ]),
    '<< /Title (Part one) /Parent 3 0 R /First 11 0 R /Last 12 0 R /Count 2 /Next 13 0 R /Dest [4 0 R /XYZ 0 760 0] >>',
    '<< /Title (One) /Parent 10 0 R /Next 12 0 R /Dest [4 0 R /XYZ 0 760 0] >>',
    '<< /Title (Two) /Parent 10 0 R /Prev 11 0 R /Dest [4 0 R /XYZ 0 400 0] >>',
    '<< /Title (Three) /Parent 3 0 R /Prev 10 0 R /Dest [8 0 R /FitH 760] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let result = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(result));
    result += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(result);
  result += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return bytes(Buffer.from(result));
}

test('PDF nested bookmarks target exact extracted items mid-page and span physical pages', async () => {
  const document = await importPDF(pdfFixture(true), 'Bookmarked.pdf');
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.equal(document.sections.length, 3);
  assert.deepEqual(
    units.map((unit) => unit.title),
    ['One', 'Two', 'Three'],
  );
  assert.equal(units[1].section, 0, 'second unit begins in first physical page');
  assert.equal(index.words[units[1].start].text, 'Section');
  const second = getTextRange(document, index, units[1].start, units[1].end).text;
  assert.ok(second.startsWith('Section two'));
  assert.ok(second.includes('Second unit continues on this physical page.'));
  assert.equal(units[2].section, 2);
  assertPartition(document, index, units);
});

test('PDF without bookmarks and legacy page-only imports remain one whole-document unit', async () => {
  const document = await importPDF(pdfFixture(false), 'No bookmarks.pdf');
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.equal(document.sections.length, 3);
  assert.equal(document.outline, undefined);
  assert.equal(units.length, 1);
  assert.equal(units[0].title, 'No bookmarks');
  assert.equal(readingUnitAt(units, 0), units[0]);
  assert.equal(readingUnitAt(units, index.words.length), units[0]);
  assertPartition(document, index, units);
});

test('Shared author destinations have one source interval and exact boundary lookup', () => {
  const document = {
    id: 'shared',
    title: 'Book',
    format: 'text',
    author: '',
    importedAt: 0,
    warnings: [],
    sections: [
      {
        id: 's',
        title: 'Physical source',
        blocks: [{ id: 'b', kind: 'paragraph', text: 'One two three four five six.' }],
      },
    ],
    outline: [
      { id: 'p', title: 'Parent', section: 0, block: 0, offset: 0, depth: 0 },
      { id: 'a', title: 'Child', section: 0, block: 0, offset: 0, depth: 1 },
      { id: 'b', title: 'Next', section: 0, block: 0, offset: 14, depth: 0 },
    ],
  };
  const index = indexDocument(document);
  const units = getReadingUnits(document, index);
  assert.deepEqual(
    units.map((unit) => unit.title),
    ['Child', 'Next'],
  );
  assert.equal(readingUnitAt(units, units[1].start), units[1]);
  assert.equal(readingUnitAt(units, units[1].start - 1), units[0]);
  assertPartition(document, index, units);
});

if (process.env.CADENCE_EPUB_PATH)
  test('External EPUB outline partitions every source word exactly once', async () => {
    const raw = await readFile(process.env.CADENCE_EPUB_PATH);
    const document = await importEPUB(bytes(raw), 'external.epub');
    const index = indexDocument(document);
    assert.ok(index.words.length > 0);
    assertPartition(document, index, getReadingUnits(document, index));
  });
