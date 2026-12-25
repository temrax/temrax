import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { placesOf } from '../../src/places.ts';
import { git } from './gate-world.ts';
import { gitPath, makeHost } from './world.ts';

const SETTINGS = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
};

/** A project whose only test writes a witness and then waits for the file `go` beside the project. */
export function project(t: TestContext) {
  const { host, root, home, output } = makeHost(t);
  const main = join(root, 'main');
  mkdirSync(join(main, 'test'), { recursive: true });
  const files = {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
    'temrax.config.json': JSON.stringify(SETTINGS),
    'test/a.test.mjs': `
      import { appendFileSync, existsSync } from 'node:fs';
      import { basename } from 'node:path';
      import test from 'node:test';
      const name = basename(process.cwd());
      const say = (word) => appendFileSync(${JSON.stringify(join(root, 'witness'))}, word + ' ' + name + ' ' + process.pid + '\\n');
      test('passes in its own time', async () => {
        say('begin');
        for (const end = Date.now() + 120000; !existsSync(${JSON.stringify(join(root, 'go'))}); )
          if (Date.now() > end) throw new Error('nobody let the test go');
          else await new Promise((resolve) => setTimeout(resolve, 50));
        say('end');
      });
    `,
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(main, name), content);
  const commit = (folder: string, message: string) => {
    git(folder, ['add', '--all']);
    git(folder, ['commit', '--quiet', '--message', message]);
    return git(folder, ['rev-parse', 'HEAD']);
  };
  git(main, ['init', '--quiet', '--initial-branch=main']);
  const base = commit(main, 'Start');
  const change = (folder: string, name: string, extra: Readonly<Record<string, string>> = {}) => {
    writeFileSync(join(folder, `${name}.txt`), name);
    for (const [path, content] of Object.entries(extra)) writeFileSync(join(folder, path), content);
    return { folder, head: commit(folder, `Change ${name}`) };
  };
  const worktree = (name: string, extra: Readonly<Record<string, string>> = {}) => {
    const folder = join(root, name);
    git(main, ['worktree', 'add', '--quiet', '-b', name, folder, base]);
    return change(folder, name, extra);
  };
  const clone = (name: string, extra: Readonly<Record<string, string>> = {}) => {
    const folder = join(root, name);
    git(main, ['clone', '--quiet', main, folder]);
    return change(folder, name, extra);
  };
  const witness = () =>
    existsSync(join(root, 'witness'))
      ? readFileSync(join(root, 'witness'), 'utf8').trim().split('\n')
      : [];
  const until = async (done: () => boolean, what: string) => {
    for (const end = Date.now() + 120_000; !done(); await delay(50))
      assert.ok(Date.now() < end, `${what}: ${witness().join(', ')}`);
  };
  const argv = (folder: string, operation = 'run', ...more: readonly string[]) => [
    ...['verify', operation, '--repository', folder, '--base', base, '--git', gitPath(), ...more],
  ];
  const verify = (folder: string, ...rest: readonly string[]) => verifyOn({}, folder, ...rest);
  const verifyOn = async (seams: Partial<Host>, folder: string, ...rest: readonly string[]) => {
    const lines: string[] = [];
    const write = (line: string) => void lines.push(line);
    const exit = await run(argv(folder, ...rest), { ...host, write, ...seams });
    return { exit, answer: JSON.parse(lines.at(-1)!) };
  };
  /** The same call in a process of its own, as the terminal of another agent makes it. */
  const verifyApart = (folder: string, ...rest: readonly string[]) => {
    const source = (name: string) =>
      JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', '..', 'src', name)).href);
    const program = `
      const { run } = await import(${source('cli.ts')});
      const { processHost } = await import(${source('host.ts')});
      const host = { ...processHost(), home: ${JSON.stringify(home)} };
      process.exitCode = await run(${JSON.stringify(argv(folder, ...rest))}, host);`;
    const temrax = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => temrax.kill('SIGKILL'));
    const printed = text(temrax.stdout);
    const ended = once(temrax, 'close').then(async ([exit]) => {
      const lines = (await printed).trim().split('\n');
      return { exit: exit as number, answer: exit === null ? null : JSON.parse(lines.at(-1)!) };
    });
    return { temrax, ended };
  };
  return {
    ...{ host, root, home, output, worktree, clone, witness, until, argv, verify, verifyOn },
    verifyApart,
    /** A Temrax of its own process that verifies `folder`; the answer ends it hard. */
    async stopped(folder: string, name: string) {
      const source = (file: string) =>
        JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', '..', 'src', file)).href);
      const program = `
        const { run } = await import(${source('cli.ts')});
        const { processHost } = await import(${source('host.ts')});
        await run(${JSON.stringify(argv(folder))}, { ...processHost(), home: ${JSON.stringify(home)} });`;
      const temrax = spawn(process.execPath, ['--input-type=module', '--eval', program], {
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      t.after(() => temrax.kill('SIGKILL'));
      await until(
        () => witness().some((line) => line.startsWith(`begin ${name} `)),
        'the test begins',
      );
      temrax.kill('SIGKILL');
      await once(temrax, 'exit');
    },
    /** The folders of the verifications, without the record of the owners. */
    folders: () =>
      readdirSync(join(placesOf(home).state, 'verify', 'jobs'))
        .filter((name) => name !== 'owners')
        .map((name) => join(placesOf(home).state, 'verify', 'jobs', name)),
    begun: (name: string) => witness().some((line) => line.startsWith(`begin ${name} `)),
    letGo: () => writeFileSync(join(root, 'go'), ''),
    jobs: () => readdirSync(join(placesOf(home).state, 'verify', 'jobs')),
    reports: () =>
      readdirSync(join(placesOf(home).state, 'verify')).filter((name) =>
        name.startsWith('reports-'),
      ),
  };
}

export const RED = {
  'test/red.test.mjs':
    "import test from 'node:test';\ntest('green', () => {});\ntest('red', () => { throw new Error('no'); });\n",
};

/** What an answer says of its own run. */
export const told = ({ exit, answer }: { readonly exit: number; readonly answer: any }) => {
  const { outcome, reason, stopped, counts, obligations, failures = [] } = answer;
  const failed = failures.map((step: { failed: unknown }) => step.failed);
  return { exit, outcome, reason, stopped, counts, obligations, failed };
};
