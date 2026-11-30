import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DOMMatrix, Path2D, ImageData } from '@napi-rs/canvas';
Object.assign(globalThis, { DOMMatrix, Path2D, ImageData });
globalThis.pdfjsWorker = await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
const { importPDF, indexDocument, getTextRange } = await import('../lib/reader/documents.ts');
const raw = await readFile(new URL('../public/samples/alice.pdf', import.meta.url));
const doc = await importPDF(
  raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
  'Alice’s Adventures in Wonderland.pdf',
);
const index = indexDocument(doc);
assert.equal(doc.format, 'pdf');
assert.equal(doc.sections.length, 92);
assert.ok(index.words.length > 20000);
const narrative = doc.sections.find((s) =>
  s.blocks.some((b) => b.text.includes('Alice was beginning')),
);
assert.ok(narrative);
const range = getTextRange(doc, index, 0, index.words.length);
for (const word of range.wordOffsets)
  assert.equal(range.text.slice(word.start, word.end), index.words[word.index].text);
await assert.rejects(importPDF(new TextEncoder().encode('not a pdf').buffer), /could not be read/);
console.log(
  JSON.stringify(
    {
      at: new Date().toISOString(),
      pass: true,
      title: doc.title,
      pages: doc.sections.length,
      words: index.words.length,
      narrativePage: narrative.title,
      warnings: doc.warnings,
      checks: [
        '92-page real public PDF imports',
        'Narrative text present',
        'Every word offset maps back to extracted text',
        'Invalid PDF fails clearly',
      ],
    },
    null,
    2,
  ),
);
