import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { DOMMatrix, Path2D, ImageData } from '@napi-rs/canvas';
import { buildPages, blockPageSlice, isSectionStart } from '../lib/reader/presentation.ts';

Object.assign(globalThis, {
  DOMMatrix,
  Path2D,
  ImageData,
  DOMParser: new JSDOM('').window.DOMParser,
});
globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const { importEPUB, importPDF, indexDocument } = await import('../lib/reader/documents.ts');
const bytes = (raw) => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

function verifyFullDocument(document) {
  const index = indexDocument(document);
  const original = structuredClone(index);
  for (const budget of [47, 113, 220, 350]) {
    const pages = buildPages(document, index, budget);
    assert.deepEqual(
      pages.flatMap((page) => index.words.slice(page.start, page.end).map((word) => word.index)),
      index.words.map((word) => word.index),
      `Every source word appears once at budget ${budget}`,
    );
    assert.equal(
      pages.filter((page) => isSectionStart(page, index)).length,
      document.sections.length,
    );
    document.sections.forEach((section, si) => {
      const sectionPages = pages.filter((page) => page.section === si);
      section.blocks.forEach((block, bi) => {
        const all = index.blockWords[`${si}:${bi}`];
        if (!all.length) return;
        const fragments = sectionPages
          .map((page) => blockPageSlice(block, all, page))
          .filter(Boolean);
        assert.equal(
          fragments.map((part) => block.text.slice(part.start, part.end)).join(''),
          block.text,
          `Exact block text survives reflow at section ${si}, block ${bi}, budget ${budget}`,
        );
      });
    });
    assert.deepEqual(index, original, 'Display pagination does not mutate source offsets or IDs');
  }
  return {
    sections: document.sections.length,
    words: index.words.length,
    budgets: [47, 113, 220, 350],
  };
}

test('complete bundled 92-page PDF retains source text and IDs through repagination', async () => {
  const raw = await readFile(new URL('../public/samples/alice.pdf', import.meta.url));
  const document = await importPDF(bytes(raw), 'public-sample.pdf');
  assert.equal(document.sections.length, 92);
  assert.ok(indexDocument(document).words.length > 20000);
  verifyFullDocument(document);
});

test(
  'complete external EPUB retains source text and IDs through repagination',
  {
    skip: !process.env.CADENCE_EPUB_PATH,
  },
  async () => {
    const raw = await readFile(process.env.CADENCE_EPUB_PATH);
    const document = await importEPUB(bytes(raw), 'external.epub');
    assert.ok(indexDocument(document).words.length > 0);
    const summary = verifyFullDocument(document);
    console.log(
      JSON.stringify({ fixture: 'external EPUB (private contents omitted)', ...summary }),
    );
  },
);
