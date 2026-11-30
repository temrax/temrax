// The checked `gh` command: texts are checked before `gh` runs, `gh` is a stub, no network.
// gitleaks must be on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { PUBLIC_LIST_FOLDER, loadSearchList } from '../../.githooks/lib/search-list.ts';
import {
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
} from '../../.githooks/test/sandbox.ts';
import { CommandRefused, runCheckedGh, type MergingAccount } from '../checked-gh.ts';

const CHECKED_GH = path.resolve(import.meta.dirname, '..', 'checked-gh.ts');
const EXIT_FINDINGS = 1;

interface GhCall {
  readonly args: readonly string[];
  readonly fileContents: ReadonlyMap<number, string>;
}

interface Fixture {
  readonly folder: string;
  readonly calls: GhCall[];
  readonly output: string[];
  writeText(name: string, content: string): string;
  run(args: readonly string[], account?: MergingAccount): number;
}

const CLEAN_ACCOUNT: MergingAccount = { name: 'Ada Example', login: 'ada-example' };

/** A stub `gh` that records its arguments and the content of every file argument at call time. */
function fixture(t: TestContext): Fixture {
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-checked-gh-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const searchList = loadSearchList({
    publicFolder: PUBLIC_LIST_FOLDER,
    privateFile: writePrivateList(path.join(folder, 'private')),
  });
  const calls: GhCall[] = [];
  const output: string[] = [];
  return {
    folder,
    calls,
    output,
    writeText(name, content) {
      const file = path.join(folder, name);
      writeFileSync(file, content);
      return file;
    },
    run(args, account = CLEAN_ACCOUNT) {
      return runCheckedGh(args, searchList, {
        runGh(ghArgs) {
          const fileContents = new Map<number, string>();
          ghArgs.forEach((argument, index) => {
            const file = argument.replace(
              /^(--body-file=|--input=|-F=[^=]*=@|-F[^=]*=@|[^=]*=@)/,
              '',
            );
            try {
              fileContents.set(index, readFileSync(path.resolve(folder, file), 'utf8'));
            } catch {
              // not a file argument
            }
          });
          calls.push({ args: ghArgs, fileContents });
          return 0;
        },
        readMergingAccount: () => account,
        say: (line) => output.push(line),
        workingFolder: folder,
      });
    },
  };
}

test('a pull request text with a blocked name is rejected; list and rule are named, the text is not', (t) => {
  const f = fixture(t);
  const body = f.writeText('body.md', `## Summary\n\nWritten with ${PRIVATE_WORD}.\n`);

  const status = f.run(['pr', 'create', '--title', 'Add a feature', '--body-file', body]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0, 'gh must not run');
  const printed = f.output.join('\n');
  assert.match(printed, /blocked: private list rule line 2 \[Z3\] in text body\.md line 3/);
  assert.match(printed, /nothing sent/);
  assert.doesNotMatch(printed, new RegExp(PRIVATE_WORD, 'i'));
  assert.doesNotMatch(printed, /Written with/);
});

test('a clean text reaches gh unchanged, through a checked copy that is removed afterwards', (t) => {
  const f = fixture(t);
  const text = '## Summary\n\nA clean body with ümlauts and `code`.\r\nSecond line.\n';
  const body = f.writeText('body.md', text);
  const args = ['pr', 'create', '--draft', '--title', 'Add a feature', '--body-file', body];

  const status = f.run(args);

  assert.equal(status, 0);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 6), args.slice(0, 6));
  const copy = call.args[6] ?? '';
  assert.notEqual(copy, body, 'gh reads the checked copy');
  assert.equal(call.fileContents.get(6), text);
  assert.match(copy, /^\.checked-gh-[^\\/]+[\\/]text-0$/, 'a short relative path, no host path');
  assert.throws(() => readFileSync(path.resolve(f.folder, copy)), /ENOENT/);
});

test('gh api options are read with their values, so no file hides behind one', (t) => {
  const f = fixture(t);
  const dirty = f.writeText('dirty.json', JSON.stringify({ body: PRIVATE_WORD }));

  const hidden = ['api', '-X', 'POST', 'repos/o/r/issues', '--template', '-F', '--input', dirty];
  assert.throws(() => f.run(hidden), CommandRefused);
  assert.equal(f.run(['api', '-X', 'POST', 'repos/o/r/issues', '--input', dirty]), EXIT_FINDINGS);
  assert.equal(f.run(['api', 'repos/o/r/issues', '--jq', '.x', `--input=${dirty}`]), 1);
  assert.throws(() => f.run(['api', 'repos/o/r', '--unknown', dirty]), CommandRefused);
  assert.throws(() => f.run(['api', 'repos/o/r', '-iX', 'GET']), CommandRefused);
  assert.throws(() => f.run(['api', '--', 'repos/o/r']), CommandRefused);
  assert.equal(f.calls.length, 0);
  assert.equal(f.run(['api', '-i', '--paginate', 'repos/o/r/pulls', '-q', '.[].number']), 0);
  assert.equal(f.calls.length, 1);
});

test('a blocked name in the title is rejected', (t) => {
  const f = fixture(t);
  const body = f.writeText('body.md', 'clean\n');

  const status = f.run([
    'issue',
    'create',
    '--title',
    `About ${PRIVATE_WORD}`,
    '--body-file',
    body,
  ]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.match(f.output.join('\n'), /private list rule line 2 \[Z3\] in text gh arguments line 4/);
});

test('a secret in a comment body is rejected by gitleaks without printing it', (t) => {
  const f = fixture(t);
  const token = fakeGithubToken();
  const body = f.writeText('comment.md', `token ${token}\n`);

  const status = f.run(['pr', 'comment', '7', '--body-file', body]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  const printed = f.output.join('\n');
  assert.match(printed, /blocked: gitleaks rule github-pat \[Z0\]/);
  assert.ok(!printed.includes(token));
});

test('review and edit texts are checked like bodies', (t) => {
  const f = fixture(t);
  const dirty = f.writeText('review.md', `${PRIVATE_WORD}\n`);
  const clean = f.writeText('edit.md', 'clean\n');

  assert.equal(f.run(['pr', 'review', '7', '--approve', '--body-file', dirty]), EXIT_FINDINGS);
  assert.equal(f.run(['issue', 'edit', '3', `--body-file=${clean}`]), 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]?.fileContents.get(3), 'clean\n');
});

test('options that bypass the check are refused before anything runs', (t) => {
  const f = fixture(t);
  const body = f.writeText('body.md', 'clean\n');
  const refused: string[][] = [
    ['pr', 'create', '--title', 'x', '--body', 'inline'],
    ['pr', 'create', '--title', 'x', '-b', 'inline'],
    ['pr', 'create', '--fill'],
    ['pr', 'create', '--web'],
    ['issue', 'create', '--title', 'x', '--editor'],
    ['issue', 'comment', '3', '--body-file', '-'],
    ['pr', 'comment', '3', '--body-file'],
    ['pr', 'create', '--title', 'x', '--template', 'bug.md'],
    ['pr', 'create', '-dw'],
    ['pr', 'merge', '7', '--squash', '--admin'],
    ['pr', 'merge', '7', '--squash', '--auto'],
    ['pr', 'merge', '7', '--squash', '--body=inline'],
    ['api', '--input', '-', 'repos/x/y/issues'],
    ['api', 'repos/x/y/issues', '-F', 'body=@-'],
    ['api', 'repos/x/y/issues', '-iF', `body=@${body}`],
    ['release', 'create', 'v1', '--notes-file', body],
    ['pr', '--repo=o/r', 'merge', '7', '--squash', '--admin'],
    ['pr', '-R', 'o/r', 'merge', '7', '--squash'],
    ['pr', 'merge', '7', '--squash', '--repo', 'other.example/o/r'],
    ['pr', 'merge', '7', '--squash', '--repo=o/r'],
    ['issue'],
    ['api', 'repos/x/y/issues', '-F=body=@-'],
  ];

  for (const args of refused) {
    assert.throws(() => f.run(args), CommandRefused, args.join(' '));
  }
  assert.equal(f.calls.length, 0);
});

test('a merge is refused when the display name of the merging account hits a list; the name is never printed', (t) => {
  const f = fixture(t);
  const account = { name: `Ada ${PRIVATE_WORD}`, login: 'ada-example' };

  const status = f.run(['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc'], account);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  const printed = f.output.join('\n');
  assert.match(printed, /private list rule line 2 \[Z3\] in merging account display name/);
  assert.match(printed, /merge refused/);
  assert.doesNotMatch(printed, new RegExp(PRIVATE_WORD, 'i'));
  assert.doesNotMatch(printed, /Ada/);
});

test('a merge with a clean display name runs gh; an empty name is replaced by the login', (t) => {
  const f = fixture(t);
  const args = ['pr', 'merge', '7', '--squash', '--match-head-commit', 'abc'];

  assert.equal(f.run(args), 0);
  assert.deepEqual(f.calls[0]?.args, args);
  assert.equal(f.run(args, { name: ' ', login: PRIVATE_WORD }), EXIT_FINDINGS);
  assert.equal(f.calls.length, 1);
});

test('an API write is checked: fields, input file and file fields', (t) => {
  const f = fixture(t);
  const dirty = f.writeText('input.json', JSON.stringify({ body: PRIVATE_WORD }));
  const clean = f.writeText('field.md', 'clean field\n');

  assert.equal(f.run(['api', '-X', 'PATCH', 'repos/x/y', '-f', `description=${PRIVATE_WORD}`]), 1);
  assert.equal(f.run(['api', 'repos/x/y/issues', '--input', dirty]), EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.equal(f.run(['api', '-X', 'POST', 'repos/x/y/issues', '-F', `body=@${clean}`]), 0);
  assert.equal(f.calls[0]?.fileContents.get(5), 'clean field\n');
  assert.match(f.calls[0]?.args[5] ?? '', /^body=@/);

  // gh reads -F=key=@file like -F key=@file
  assert.equal(f.run(['api', 'repos/x/y/issues', `-F=body=@${dirty}`]), EXIT_FINDINGS);
  assert.equal(f.run(['api', 'repos/x/y/issues', `-Fbody=@${clean}`]), 0);
  assert.equal(f.run(['api', 'repos/x/y/issues', `-F=body=@${clean}`]), 0);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2]?.fileContents.get(2), 'clean field\n');
  assert.match(f.calls[2]?.args[2] ?? '', /^-F=body=@/);
  assert.notEqual(f.calls[2]?.args[2], `-F=body=@${clean}`);
});

// End to end through the command line with a stub `gh` first on PATH. The stub is a shell script,
// which Node starts only on POSIX; Linux CI runs this test.
test('command line: blocked text exits 1 without running gh, a clean text reaches gh', (t) => {
  if (process.platform === 'win32') {
    t.skip('the stub gh is a shell script');
    return;
  }
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'temrax.privateCheck', writePrivateList(path.join(sandbox.root, 'p'))]);
  const bin = path.join(sandbox.root, 'bin');
  mkdirSync(bin);
  const record = path.join(sandbox.root, 'gh-record.txt');
  const stub = path.join(bin, 'gh');
  writeFileSync(
    stub,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\nfor last; do :; done\ncat "$last" >> "${record}"\n`,
  );
  chmodSync(stub, 0o755);
  const env = { ...sandbox.env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` };
  const run = (body: string) => {
    sandbox.write('body.md', body);
    return spawnSync(
      process.execPath,
      [CHECKED_GH, 'pr', 'create', '--title', 'T', '--body-file', 'body.md'],
      { cwd: sandbox.repository, env, encoding: 'utf8' },
    );
  };

  const blocked = run(`uses ${PRIVATE_WORD}\n`);
  assert.equal(blocked.status, EXIT_FINDINGS, blocked.stderr);
  assert.match(blocked.stderr, /checked-gh: blocked: private list rule line 2 \[Z3\]/);
  assert.ok(!blocked.stderr.toLowerCase().includes(PRIVATE_WORD));
  assert.throws(() => readFileSync(record), /ENOENT/);

  const clean = run('clean body\n');
  assert.equal(clean.status, 0, clean.stderr);
  const recorded = readFileSync(record, 'utf8');
  assert.match(recorded, /^pr\ncreate\n--title\nT\n--body-file\n.+\nclean body\n$/);
});
