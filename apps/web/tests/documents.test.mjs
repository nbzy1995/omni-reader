import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { zipSync, strToU8 } from 'fflate';
const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.DOMParser = dom.window.DOMParser;
const { importEPUB, importFile, indexDocument, getTextRange, importArticleHTML, blocksFromHTML } =
  await import('../lib/reader/documents.ts');
const bytes = (a) => a.buffer.slice(a.byteOffset, a.byteOffset + a.byteLength);
const epub = (overrides) =>
  bytes(
    zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8(
        '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
      'OEBPS/book.opf': strToU8(
        '<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture</dc:title><dc:creator>Tester</dc:creator></metadata><manifest><item id="b" href="second.xhtml" media-type="application/xhtml+xml"/><item id="a" href="first.xhtml" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx"><itemref idref="a"/><itemref idref="b"/></spine></package>',
      ),
      'OEBPS/toc.ncx': strToU8(
        '<ncx><navMap><navPoint><navLabel><text>First chapter</text></navLabel><content src="first.xhtml"/></navPoint><navPoint><navLabel><text>Second chapter</text></navLabel><content src="second.xhtml"/></navPoint></navMap></ncx>',
      ),
      'OEBPS/first.xhtml': strToU8(
        '<html><body><p>“Hello,  world!” she said.</p><p>Next\nline.</p><script>doNotReadThis()</script><p hidden>hidden text</p></body></html>',
      ),
      'OEBPS/second.xhtml': strToU8('<html><body><p>第二章。你好世界！</p></body></html>'),
      ...overrides,
    }),
  );
let fixture;
await test('EPUB follows spine order instead of manifest order and resolves NCX chapter titles', async () => {
  fixture = await importEPUB(epub());
  assert.equal(fixture.title, 'Fixture');
  assert.equal(fixture.author, 'Tester');
  assert.deepEqual(
    fixture.sections.map((s) => s.title),
    ['First chapter', 'Second chapter'],
  );
  assert.equal(fixture.sections[0].blocks[0].text, '“Hello,  world!” she said.');
  assert.equal(fixture.sections[0].blocks.length, 2);
});
await test('Source ranges keep punctuation, doubled spaces, and original newlines with exact word offsets', () => {
  const index = indexDocument(fixture);
  const text = getTextRange(fixture, index, 0, 6);
  assert.equal(text.text, '“Hello,  world!” she said.\n\nNext\nline.');
  for (const word of text.wordOffsets)
    assert.equal(text.text.slice(word.start, word.end), index.words[word.index].text);
  assert.equal(getTextRange(fixture, index, 1, 3).text, 'world!” she ');
  assert.deepEqual(getTextRange(fixture, index, 4, 4), { text: '', wordOffsets: [] });
});
await test('Unspaced Chinese is indexed as multiple words without rewriting characters', () => {
  const index = indexDocument(fixture);
  const first = index.sectionStarts[1];
  const words = index.words.slice(first);
  assert.ok(words.length > 1);
  const range = getTextRange(fixture, index, first, index.words.length);
  assert.equal(range.text, '第二章。你好世界！');
});
await test('Corrupt EPUB gives a user-readable failure', async () => {
  await assert.rejects(importEPUB(bytes(strToU8('broken'))), /could not be opened/);
});
await test('DRM encryption is rejected without bypassing it', async () => {
  const b = epub({
    'META-INF/encryption.xml': strToU8(
      '<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>',
    ),
  });
  await assert.rejects(importEPUB(b), /DRM/);
});
await test('Plaintext text import preserves text exactly', async () => {
  const f = new File(['Alpha,  beta.\nSecond line.\n\nLast paragraph!'], 'notes.txt', {
    type: 'text/plain',
  });
  const d = await importFile(f);
  const i = indexDocument(d);
  assert.equal(
    getTextRange(d, i, 0, i.words.length).text,
    'Alpha,  beta.\nSecond line.\n\nLast paragraph!',
  );
});
await test('Local HTML imports as inert readable text, preserving punctuation', async () => {
  const f = new File(
    [
      '<html><head><title>A local story</title><meta name="author" content="An author"></head><body><h1>Chapter One</h1><p>Exact <em>words</em>, unchanged.</p><script>doNotExecute()</script><iframe src="https://example.org"></iframe></body></html>',
    ],
    'story.html',
    { type: 'text/html' },
  );
  const d = await importFile(f);
  assert.equal(d.title, 'A local story');
  assert.equal(d.author, 'An author');
  assert.deepEqual(
    d.sections[0].blocks.map((b) => b.text),
    ['Chapter One', 'Exact words, unchanged.'],
  );
  assert.equal(d.sourceUrl, undefined);
});
await test('Article importer excludes executable content and retains article words', async () => {
  const html =
    '<html><head><title>A small article</title></head><body><article><h1>A small article</h1><p>This is a sufficiently substantial article paragraph with exact words and punctuation. It describes the source text, without asking the reader to execute anything.</p><p>There is another complete paragraph here to make this article representative of actual reading and narrating.</p><script>dangerous()</script></article></body></html>';
  const d = await importArticleHTML(html, 'https://www.example.org/article');
  assert.equal(d.format, 'article');
  assert.ok(d.sections[0].blocks.some((b) => b.text.includes('exact words and punctuation.')));
  assert.ok(!d.sections[0].blocks.some((b) => b.text.includes('dangerous')));
});
await test('Nested lists and table cells are extracted once', () => {
  const d = new DOMParser().parseFromString(
    '<html><body><ul><li><p>First item.</p><ul><li>Child item.</li></ul></li></ul><table><tr><td><p>Cell one.</p></td><td>Cell two.</td></tr></table></body></html>',
    'text/html',
  );
  assert.deepEqual(
    blocksFromHTML(d, 'x').map((b) => b.text),
    ['First item.', 'Child item.', 'Cell one.', 'Cell two.'],
  );
});
if (process.env.CADENCE_EPUB_PATH)
  await test('External EPUB retains exact source word offsets', async () => {
    const raw = await readFile(process.env.CADENCE_EPUB_PATH);
    const document = await importEPUB(bytes(raw), 'external.epub');
    const index = indexDocument(document);
    assert.ok(index.words.length > 0);
    const range = getTextRange(document, index, 0, index.words.length);
    for (const word of range.wordOffsets) {
      assert.equal(range.text.slice(word.start, word.end), index.words[word.index].text);
    }
  });
