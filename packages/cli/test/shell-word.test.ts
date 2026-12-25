// A path as one word of a printed command: the shell of this system reads it back unchanged, or no
// command holds it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { shellWord } from '../src/shell-word.ts';

/** What the shell hands to a program for this word. */
const readBack = (word: string) => {
  const program = `"${process.execPath}" -e "process.stdout.write(process.argv[1])"`;
  return process.platform === 'win32'
    ? execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `& ${program.replaceAll('"', "'")} ${word}`],
        { encoding: 'utf8', windowsHide: true },
      )
    : execFileSync('/bin/sh', ['-c', `${program} ${word}`], { encoding: 'utf8' });
};

test('a shell reads a printed path as exactly this path', () => {
  assert.equal(
    shellWord('.claude/skills/temrax-spec/SKILL.md'),
    '.claude/skills/temrax-spec/SKILL.md',
  );
  for (const path of [
    ...['shared/our skills/a.md', 'x$(echo HIT)/a.md', 'x`date`/a.md', '$HOME/a.md', '${HOME}.md'],
    ...['a;echo HIT', 'a&&echo HIT', 'a|sort', 'a#b', '#a', '~/a.md', '{a,b}.md', '(a).md', 'a!b'],
    ...['%PATH%/a.md', '@scope/a.md', 'a,b.md', 'größe.md', '+a', 'a=b', 'a^b', 'a>b', 'a]b'],
  ]) {
    const word = shellWord(path);
    assert.ok(word, path);
    assert.equal(readBack(word), path);
  }
});

test('a name that no word can hold in both shells gets none', () => {
  for (const path of [
    ...[
      '',
      "it's.md",
      'a"b.md',
      'a\u2019b.md',
      'a\u2018b.md',
      'a\u201bb.md',
      'a\nb.md',
      'a\u2028b',
    ],
    ...['a\u0007b', 'a*b.md', 'a?b.md', 'a[b].md', 'a\\b.md', '-rf/a.md', ':(glob)a', ':/a.md'],
  ])
    assert.equal(shellWord(path), null, JSON.stringify(path));
});
