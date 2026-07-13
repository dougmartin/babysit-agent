// Pure-logic tests for src/prompts.ts, run against the compiled out/prompts.js:
//   npm test        (compiles first)
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  extractTokens,
  fillTokens,
  formatPromptsMarkdown,
  parsePromptsMarkdown,
} = require('../out/prompts');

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
