// The checked `gh` command: its own verbs, texts checked before `gh` runs, `gh` is a stub, no
// network. gitleaks must be on PATH.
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
import {
  CommandRefused,
  planCall,
  runCheckedGh,
  targetOfOrigin,
  type MergingAccount,
} from '../checked-gh.ts';

const CHECKED_GH = path.resolve(import.meta.dirname, '..', 'checked-gh.ts');
const EXIT_FINDINGS = 1;
const COMMIT = 'a'.repeat(40);

interface GhCall {
  readonly args: readonly string[];
  /** Content of every `--option=<file>` argument at call time, by option. */
  readonly files: ReadonlyMap<string, string>;
}

interface Fixture {
  readonly folder: string;
  readonly calls: GhCall[];
  readonly output: string[];
  writeText(name: string, content: string): string;
  run(args: readonly string[], account?: MergingAccount): number;
}

const CLEAN_ACCOUNT: MergingAccount = { name: 'Ada Example', login: 'ada-example' };
const FILE_OPTIONS = ['--body-file'];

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
          const files = new Map<string, string>();
          for (const argument of ghArgs) {
            const [option = '', value = ''] = argument.split(/=(.*)/s);
            if (FILE_OPTIONS.includes(option)) {
              files.set(option, readFileSync(path.resolve(folder, value), 'utf8'));
            }
          }
          calls.push({ args: ghArgs, files });
          return 0;
        },
        readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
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

  const status = f.run([
    'pr',
    'create',
    '--title',
    'Add a feature',
    '--body-file',
    body,
    '--draft',
  ]);

  assert.equal(status, 0);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 5), [
    'pr',
    'create',
    '--repo=github.com/o/r',
    '--title=Add a feature',
    '--draft',
  ]);
  assert.equal(call.files.get('--body-file'), text);
  const copy = call.args.at(-1) ?? '';
  assert.match(copy, /^--body-file=\.checked-gh-[^\\/]+[\\/]text-0$/, 'short relative path');
  assert.throws(() => readFileSync(path.resolve(f.folder, copy.split('=')[1] ?? '')), /ENOENT/);
});

test('the command builds the gh call of each verb itself', () => {
  const plans: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
    [
      ['pr', 'edit', '7', '--title=New'],
      ['pr', 'edit', '7', '--title=New'],
    ],
    [
      ['pr', 'review', '7', '--approve'],
      ['pr', 'review', '7', '--approve'],
    ],
    [
      ['pr', 'ready', '7'],
      ['pr', 'ready', '7'],
    ],
    [
      ['pr', 'update-branch', '7'],
      ['pr', 'update-branch', '7'],
    ],
    [
      ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--delete-branch'],
      ['pr', 'merge', '7', `--match-head-commit=${COMMIT}`, '--delete-branch', '--squash'],
    ],
    [
      ['pr', 'create', '--title', '-starts with a dash', '--body-file', 'b.md'],
      ['pr', 'create', '--title=-starts with a dash'],
    ],
  ];
  for (const [args, ghArgs] of plans) assert.deepEqual(planCall(args).ghArgs, ghArgs);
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
  assert.match(f.output.join('\n'), /private list rule line 2 \[Z3\] in text arguments line 2/);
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

test('review, edit and issue comment bodies are checked like pull request bodies', (t) => {
  const f = fixture(t);
  const dirty = f.writeText('dirty.md', `${PRIVATE_WORD}\n`);

  assert.equal(f.run(['pr', 'review', '7', '--comment', '--body-file', dirty]), EXIT_FINDINGS);
  assert.equal(f.run(['pr', 'edit', '7', `--body-file=${dirty}`]), EXIT_FINDINGS);
  assert.equal(f.run(['issue', 'comment', '3', '--body-file', dirty]), EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.equal(f.run(['pr', 'update-branch', '7']), 0);
  assert.deepEqual(f.calls[0]?.args, ['pr', 'update-branch', '--repo=github.com/o/r', '7']);
});

test('a text is also checked as GitHub renders it: character references, invisible characters', (t) => {
  const f = fixture(t);
  const [first = '', ...rest] = PRIVATE_WORD;
  const tail = rest.join('');
  const numeric = f.writeText('numeric.md', `Written with &#${first.charCodeAt(0)};${tail}\n`);
  const hex = f.writeText(
    'hex.md',
    `Written with &#x${first.charCodeAt(0).toString(16)};${tail}\n`,
  );
  const split = f.writeText('split.md', `Written with ${first}​${tail}\n`);
  const common = f.writeText('common.md', `Fish &amp; chips &lt;3 &quot;ok&quot;&nbsp;done\n`);

  assert.equal(f.run(['pr', 'comment', '7', '--body-file', numeric]), EXIT_FINDINGS);
  assert.equal(f.run(['pr', 'comment', '7', '--body-file', hex]), EXIT_FINDINGS);
  assert.equal(f.run(['pr', 'comment', '7', '--body-file', split]), EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.match(f.output.join('\n'), /in text numeric\.md \(rendered\)/);
  assert.doesNotMatch(f.output.join('\n'), new RegExp(PRIVATE_WORD, 'i'));
  assert.equal(f.run(['pr', 'comment', '7', '--body-file', common]), 0);
  assert.equal(f.calls.length, 1);
});

test('round 5: a named character reference other than the common ones is refused', (t) => {
  const f = fixture(t);
  const hostPath = f.writeText('path.md', 'see &sol;home&sol;someone&sol;\n');
  const shy = f.writeText('shy.md', 'quill&shy;feather\n');

  assert.throws(() => f.run(['pr', 'comment', '7', '--body-file', hostPath]), CommandRefused);
  assert.throws(() => f.run(['pr', 'comment', '7', '--body-file', shy]), CommandRefused);
  assert.throws(
    () => f.run(['pr', 'create', '--title', 'a &sol; b', '--body-file', hostPath]),
    CommandRefused,
  );
  assert.equal(f.calls.length, 0);
});

test('every call targets the repository of origin; GH_REPO and GH_HOST are refused', () => {
  const target = { host: 'github.com', repository: 'temrax/temrax' };
  for (const url of [
    'https://github.com/temrax/temrax.git',
    'https://github.com/temrax/temrax',
    'git@github.com:temrax/temrax.git',
    'ssh://git@github.com/temrax/temrax.git',
  ]) {
    assert.deepEqual(targetOfOrigin(`${url}\n`, {}), target, url);
  }
  assert.throws(
    () => targetOfOrigin('https://github.com/temrax/temrax.git', { GH_REPO: 'o/r' }),
    CommandRefused,
  );
  assert.throws(
    () => targetOfOrigin('https://github.com/temrax/temrax.git', { GH_HOST: 'x.example' }),
    CommandRefused,
  );
  assert.throws(() => targetOfOrigin('/srv/git/temrax.git', {}), CommandRefused);
});

// Earlier versions passed gh arguments through; the rows marked with a review round are forms that
// then reached gh unchecked. Now nothing outside the verbs and their options is accepted.
const REFUSED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['unknown verb', ['release', 'create', 'v1']],
  ['read verb', ['pr', 'view', '7']],
  ['no verb', []],
  ['inline body', ['pr', 'create', '--title', 'x', '--body', 'inline']],
  ['short body option', ['pr', 'create', '--title', 'x', '-b', 'inline']],
  ['fill from commits', ['pr', 'create', '--fill']],
  ['browser', ['pr', 'create', '--title', 'x', '--body-file', 'b.md', '--web']],
  ['editor', ['issue', 'create', '--title', 'x', '--editor']],
  ['template', ['pr', 'create', '--title', 'x', '--template', 'bug.md']],
  ['body from standard input', ['issue', 'comment', '3', '--body-file', '-']],
  ['missing body', ['pr', 'comment', '3']],
  ['missing title', ['pr', 'create', '--body-file', 'b.md']],
  ['body option without value', ['pr', 'comment', '3', '--body-file']],
  ['option twice', ['pr', 'comment', '3', '--body-file', 'a.md', '--body-file', 'b.md']],
  ['flag with a value', ['pr', 'create', '--title', 'x', '--body-file', 'b.md', '--draft=yes']],
  ['extra word', ['pr', 'comment', '3', 'extra', '--body-file', 'b.md']],
  ['bad number', ['pr', 'comment', '-3', '--body-file', 'b.md']],
  ['edit without change', ['pr', 'edit', '7']],
  ['review without mode', ['pr', 'review', '7', '--body-file', 'b.md']],
  ['review with two modes', ['pr', 'review', '7', '--approve', '--comment', '--body-file', 'b.md']],
  ['review comment without body', ['pr', 'review', '7', '--request-changes']],
  ['merge without head commit', ['pr', 'merge', '7']],
  ['merge with short head commit', ['pr', 'merge', '7', '--match-head-commit', 'abc123']],
  ['merge admin', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--admin']],
  ['merge auto', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--auto']],
  ['merge with inline body', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '-b', 'x']],
  [
    'round 5: base64 content through a generic API write',
    ['api', 'PUT', 'repos/o/r/contents/a.txt', '--body-file', 'b.json'],
  ],
  ['round 5: merge through a generic API write', ['api', 'PUT', 'repos/o/r/pulls/7/merge']],
  ['update-branch as rebase', ['pr', 'update-branch', '7', '--rebase']],
  ['round 1: field file with =', ['api', 'POST', 'repos/o/r/issues', '-F=body=@body.md']],
  ['round 1: options before merge', ['pr', '--repo=o/r', 'merge', '7', '--admin']],
  [
    'round 3: merge on another repository',
    ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--repo', 'other.example/o/r'],
  ],
  [
    'round 2: template hides input',
    ['api', 'POST', 'repos/o/r/issues', '--template', '-F', '--input', 'dirty.json'],
  ],
  ['api field', ['api', 'POST', 'repos/o/r/issues', '-f', 'title=x']],
  ['api cluster', ['api', 'POST', 'repos/o/r/issues', '-iF', 'body=@b.md']],
  ['api GET', ['api', 'GET', 'repos/o/r']],
  ['api lower-case method', ['api', 'post', 'repos/o/r/issues']],
  ['api endpoint like an option', ['api', 'POST', '--input']],
  ['api endpoint with a host', ['api', 'POST', 'https://example.com/x']],
  ['api graphql query inline', ['api', 'POST', 'graphql', '-f', 'query=x']],
];

test('refused: every form in the table is refused before anything runs', (t) => {
  const f = fixture(t);
  for (const [name, args] of REFUSED) {
    assert.throws(() => f.run(args), CommandRefused, name);
  }
  assert.equal(f.calls.length, 0);
});

test('a refusal never prints the refused argument', () => {
  assert.throws(
    () => planCall(['pr', 'comment', '3', PRIVATE_WORD, '--body-file', 'b.md']),
    (error: Error) => error instanceof CommandRefused && !error.message.includes(PRIVATE_WORD),
  );
});

test('a merge is refused when the display name of the merging account hits a list; the name is never printed', (t) => {
  const f = fixture(t);
  const account = { name: `Ada ${PRIVATE_WORD}`, login: 'ada-example' };

  const status = f.run(['pr', 'merge', '7', '--match-head-commit', COMMIT], account);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  const printed = f.output.join('\n');
  assert.match(printed, /private list rule line 2 \[Z3\] in merging account display name/);
  assert.match(printed, /merge refused/);
  assert.doesNotMatch(printed, new RegExp(PRIVATE_WORD, 'i'));
  assert.doesNotMatch(printed, /Ada/);
});

test('a merge with a clean display name runs gh as a squash merge; an empty name is replaced by the login', (t) => {
  const f = fixture(t);
  const args = ['pr', 'merge', '7', '--match-head-commit', COMMIT];

  assert.equal(f.run(args), 0);
  assert.deepEqual(f.calls[0]?.args, [
    'pr',
    'merge',
    '--repo=github.com/o/r',
    '7',
    `--match-head-commit=${COMMIT}`,
    '--squash',
  ]);
  assert.equal(f.run(args, { name: ' ', login: PRIVATE_WORD }), EXIT_FINDINGS);
  assert.equal(f.calls.length, 1);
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
  sandbox.git(['remote', 'add', 'origin', 'https://github.com/o/r.git']);
  const bin = path.join(sandbox.root, 'bin');
  mkdirSync(bin);
  const record = path.join(sandbox.root, 'gh-record.txt');
  const stub = path.join(bin, 'gh');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" > "${record}"`,
      'for last; do :; done',
      `cat "\${last#--body-file=}" >> "${record}"`,
      // A response that echoes the URL, and one line that shows a blocked name.
      'echo "https://github.example/o/r/pull/1"',
      `echo "account ${PRIVATE_WORD}" >&2`,
      '',
    ].join('\n'),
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
  assert.match(
    recorded,
    /^pr\ncreate\n--repo=github\.com\/o\/r\n--title=T\n--body-file=\.checked-gh-[^/]+\/text-0\nclean body\n$/,
  );
  // gh's output is passed on line by line; a line that hits the search list is withheld.
  assert.equal(clean.stdout, 'https://github.example/o/r/pull/1\n');
  assert.match(clean.stderr, /\[output line withheld: it hits the search list\]/);
  assert.ok(!clean.stderr.toLowerCase().includes(PRIVATE_WORD));
});
