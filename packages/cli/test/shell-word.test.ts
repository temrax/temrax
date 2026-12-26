// A path as one word of a printed command: every shell of this system reads it back unchanged, or no
// command holds it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { shellWord } from '../src/shell-word.ts';
import { wordsInShells } from './support/shells.ts';

test('every shell reads a printed word as exactly this text', (t) => {
  const texts = [
    ...['.claude/skills/temrax-spec/SKILL.md', 'shared/our skills/a.md', "it's ours/a.md"],
    ...['R&D/a.md', 'a;b', 'a,b.md', 'a=b', '#a', 'a#b', '~/a.md', '{a,b}.md', '(a).md', 'a]b.md'],
    ...['@scope/a.md', '+a', 'größe/a.md', 'a:b.md', 'two  blanks', ' a', "''"],
  ];
  const words = texts.map((text) => {
    const word = shellWord(text);
    assert.ok(word, text);
    return word;
  });
  assert.equal(words[0], texts[0], 'a plain path needs no quotes');
  const said = wordsInShells(t, words.join(' '));
  assert.ok(said.size >= (process.platform === 'win32' ? 2 : 1), `${said.size} shells`);
  for (const [shell, read] of said) assert.deepEqual(read, texts, shell);
});

test('a text that one of the shells or Git reads in another way gets no word', () => {
  for (const text of [
    ...['', 'x$(echo HIT)/a.md', 'x`date`/a.md', '$HOME/a.md', '%PATH%/a.md', 'a!b', 'a"b.md'],
    ...['a\u201cb.md', 'a\u201db.md', 'a\u201eb.md', 'a\nb.md', 'a\u2028b', 'a\u0007b', 'a\u00a0b'],
    ...['a*b.md', 'a?b.md', 'a[b].md', 'a\\b.md', 'a\\', 'a|b', 'a<b', 'a>b', 'a^b'],
    ...['-rf/a.md', ':(glob)a', ':/a.md'],
  ])
    assert.equal(shellWord(text), null, JSON.stringify(text));
});
