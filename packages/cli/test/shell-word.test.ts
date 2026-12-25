// A path as one word of a printed command: every shell of this system reads it back unchanged, or no
// command holds it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { shellWord } from '../src/shell-word.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';
import { removeAll } from './support/world.ts';

type Shell = readonly [program: string, args: (line: string) => string[]];
const windows = process.platform === 'win32';
const SHELLS: readonly Shell[] = windows
  ? [
      ['powershell.exe', (line) => ['-NoProfile', '-NonInteractive', '-Command', `& ${line}`]],
      ['pwsh.exe', (line) => ['-NoProfile', '-NonInteractive', '-Command', `& ${line}`]],
      ['cmd.exe', (line) => ['/d', '/s', '/c', `"${line}"`]],
    ]
  : [
      ['/bin/sh', (line) => ['-c', line]],
      ['bash', (line) => ['-c', line]],
      ['zsh', (line) => ['-c', line]],
    ];

test('every shell reads a printed word as exactly this text', (t) => {
  const root = mkdtempSync(join(temporary(), 'temrax-shell-word-'));
  t.after(() => removeAll(root));
  const script = join(root, 'print.cjs');
  writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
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
  let used = 0;
  for (const [program, args] of SHELLS) {
    if (spawnSync(program, args('exit'), { windowsHide: true }).error) continue;
    used++;
    const line = [`"${process.execPath}"`, `"${script}"`, ...words].join(' ');
    const { stdout } = spawnSync(program, args(line), {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: program === 'cmd.exe',
    });
    assert.deepEqual(JSON.parse(stdout), texts, program);
  }
  assert.ok(used >= (windows ? 2 : 1), `${used} shells`);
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
