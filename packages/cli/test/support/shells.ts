// The shells of this system, and a stand-in program that says which words reached it. A printed command is
// right when every shell hands over exactly the words that it is meant to have.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { temporary } from '../../../supervisor/test/support/temporary.ts';
import { gitPath, removeAll } from './world.ts';

type Shell = readonly [program: string, args: (line: string) => string[]];
const KNOWN: readonly Shell[] =
  process.platform === 'win32'
    ? [
        ['powershell.exe', (line) => ['-NoProfile', '-NonInteractive', '-Command', `& ${line}`]],
        ['pwsh.exe', (line) => ['-NoProfile', '-NonInteractive', '-Command', `& ${line}`]],
        ['cmd.exe', (line) => ['/d', '/s', '/c', `"${line}"`]],
        // The one that comes with Git. The other of this name starts Linux.
        [join(dirname(gitPath()), '..', '..', 'bin', 'bash.exe'), (line) => ['-c', line]],
      ]
    : [
        ['/bin/sh', (line) => ['-c', line]],
        ['bash', (line) => ['-c', line]],
        ['zsh', (line) => ['-c', line]],
        ['pwsh', (line) => ['-NoProfile', '-NonInteractive', '-Command', `& ${line}`]],
      ];

/** The words that a program gets in each shell of this system when these stand behind its name. */
export function wordsInShells(t: TestContext, line: string): ReadonlyMap<string, string[]> {
  const root = mkdtempSync(join(temporary(), 'temrax-shells-'));
  t.after(() => removeAll(root));
  const script = join(root, 'print.cjs');
  writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const said = new Map<string, string[]>();
  for (const [program, args] of KNOWN) {
    const { error, stdout } = spawnSync(
      program,
      args(`"${process.execPath}" "${script}" ${line}`),
      {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: program === 'cmd.exe',
      },
    );
    if (!error) said.set(program, JSON.parse(stdout));
  }
  return said;
}
