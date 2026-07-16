// Pure-logic tests for src/prompts.ts, run against the compiled out/prompts.js:
//   npm test        (compiles first)
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  PromptStore,
  extractTokens,
  fillTokens,
  formatPromptsMarkdown,
  hasInlineMarker,
  parsePromptsMarkdown,
} = require('../out/prompts');

function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'babysit-prompts-'));
  return new PromptStore(dir);
}

test('add appends to the end of the library', async () => {
  const store = tmpStore();
  await store.add('First', 'one');
  await store.add('Second', 'two');
  assert.deepEqual(
    store.prompts.map((p) => p.title),
    ['First', 'Second']
  );
});

test('reloadIfChanged picks up another window write, and ignores our own', async () => {
  const store = tmpStore();
  await store.add('Mine', 'one');

  // our own write is already in memory: nothing to report
  assert.equal(await store.reloadIfChanged(), false);

  // a second window (its own PromptStore over the same file) adds a prompt
  const other = new PromptStore('', store.filePath);
  await other.load();
  await other.add('Theirs', 'two');

  assert.equal(await store.reloadIfChanged(), true);
  assert.deepEqual(
    store.prompts.map((p) => p.title),
    ['Mine', 'Theirs']
  );
  assert.equal(await store.reloadIfChanged(), false); // and it settles
});

test('reloadIfChanged keeps the current list when the file is mid-write', async () => {
  const store = tmpStore();
  await store.add('Mine', 'one');
  fs.writeFileSync(store.filePath, '[{"id": "trunc');
  assert.equal(await store.reloadIfChanged(), false);
  assert.deepEqual(
    store.prompts.map((p) => p.title),
    ['Mine']
  );
});

test('extractTokens: none when the text has no placeholders', () => {
  assert.deepEqual(extractTokens('plain prompt, no tokens {not one} either'), []);
});

test('extractTokens: distinct names in order of first appearance', () => {
  assert.deepEqual(extractTokens('{{a}} {{b}} {{a}}'), ['a', 'b']);
});

test('extractTokens: names are trimmed and empty tokens ignored', () => {
  assert.deepEqual(extractTokens('{{ file path }} then {{file path}} and {{}}'), ['file path']);
});

test('fillTokens: substitutes every occurrence, including whitespace variants', () => {
  const filled = fillTokens('{{a}}/{{ a }}, {{b}}', { a: '1', b: '2' });
  assert.equal(filled, '1/1, 2');
});

test('fillTokens: leaves unknown tokens untouched', () => {
  assert.equal(fillTokens('{{a}} {{c}}', { a: 'x' }), 'x {{c}}');
});

test('hasInlineMarker: finds all-caps bracketed placeholders', () => {
  assert.equal(hasInlineMarker('Work on story [STORY] next.'), true);
  assert.equal(hasInlineMarker('Open [FILE PATH] and [PR-2].'), true);
});

test('hasInlineMarker: ignores lowercase brackets and markdown links', () => {
  assert.equal(hasInlineMarker('no markers [here] at all'), false);
  assert.equal(hasInlineMarker('see [API](https://example.com/docs)'), false);
  assert.equal(hasInlineMarker('- [ ] a checkbox'), false);
});

test('formatPromptsMarkdown: import(export(x)) round-trips single-paragraph prompts', () => {
  const prompts = [
    { title: 'Review', text: 'Review {{file}} for bugs.' },
    { title: 'Explain', text: 'Explain this code line by line.' },
  ];
  assert.deepEqual(parsePromptsMarkdown(formatPromptsMarkdown(prompts)), prompts);
});

test('formatPromptsMarkdown: writes a heading before every prompt', () => {
  const md = formatPromptsMarkdown([{ title: 'A', text: 'one' }, { title: 'B', text: 'two' }]);
  assert.equal(md, '## A\n\none\n\n## B\n\ntwo\n\n');
});

test('formatPromptsMarkdown: multi-paragraph text splits on re-import (documented caveat)', () => {
  const md = formatPromptsMarkdown([{ title: 'Two paras', text: 'first\n\nsecond' }]);
  assert.deepEqual(parsePromptsMarkdown(md), [
    { title: 'Two paras', text: 'first' },
    { title: 'Two paras (2)', text: 'second' },
  ]);
});
