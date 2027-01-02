import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { worktreeSetup } from '../src/worktree-setup.ts';
import { git } from './support/gate-world.ts';
import { command, commandWorld, configuration, suite, writeFiles } from './support/test-command.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

for (const [label, reason, setup] of [
  [
    'ignored in the main checkout',
    "ENOENT: no such file or directory, open 'config.local.json'",
    true,
  ],
  ['untracked but not ignored', 'java.nio.file.NoSuchFileException: ordinary.json', false],
  [
    'outside the project',
    "FileNotFoundError: [Errno 2] No such file or directory: '../outside.json'",
    false,
  ],
] as const) {
  test(`missing file in a linked worktree: ${label}`, async (t) => {
    const report = suite(`<testcase name="price"><failure message="${reason}"/></testcase>`);
    const world = commandWorld(
      t,
      {
        '.gitignore': 'target/\n.temrax/\nconfig.local.json\noutside.json\n',
        'plan.json': JSON.stringify({ write: { 'target/result.xml': report }, exit: 1 }),
      },
      configuration([command()]),
    );
    const linked = join(world.root, 'linked');
    git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
    writeFiles(world.repository, {
      'config.local.json': 'private contents',
      'ordinary.json': 'ordinary',
    });
    writeFiles(world.root, { 'outside.json': 'outside' });
    const args = ['--repository', linked, '--git', gitPath()];
    assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
    const answer = JSON.parse(world.lines.at(-1)!);
    assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
    assert.ok(answer.commands[0].reasons[0].reason.includes(reason));
    if (setup) {
      assert.match(
        answer.hint,
        /config\.local\.json.*run the project's own setup in this worktree/u,
      );
      assert.match(answer.hint, /Repair the cause, commit, push and run Temrax again\./u);
      assert.match(answer.hint, /If this file comes from .*setup/u);
      assert.match(answer.hint, /Do not commit this file/u);
      assert.doesNotMatch(JSON.stringify(answer), /private contents/u);
      assert.equal(existsSync(join(linked, 'config.local.json')), false);
      assert.equal(await run(['verify', 'check', ...args], world.host), 1);
      const check = JSON.parse(world.lines.at(-1)!);
      assert.match(
        check.commands[0].hint,
        /config\.local\.json.*run the project's own setup in this worktree/u,
      );
    } else assert.equal(answer.hint, withLeftRunning(cures.redTestOfSilentCommand));
  });
}

test('the built-in Node step can report the same missing file twice', async (t) => {
  const world = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    {
      ...PROJECT,
      '.gitignore': 'local.json\n.temrax/\n',
      'test/a.test.mjs': `import test from 'node:test';
import { readFileSync } from 'node:fs';
test('reads local settings', () => { readFileSync('local.json'); });
`,
    },
  );
  const linked = join(world.root, 'linked');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(world.repository, { 'local.json': 'private contents' });
  const args = ['--repository', linked, '--git', gitPath()];
  assert.equal(await run(['verify', 'check', ...args], world.host), 1);
  const check = world.line();
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  const result = world.line();
  assert.equal(result.reason, 'red_evidence', JSON.stringify(result));
  const setup = /local\.json.*run the project's own setup in this worktree/u;
  assert.match(check.commands[0].hint, setup, JSON.stringify(check));
  assert.match(result.hint, setup, JSON.stringify(result));
  assert.equal(existsSync(join(linked, 'local.json')), false);
  assert.match(result.hint, /Repair the cause/u);
  // The project's own setup produces fresh settings for this checkout.
  writeFiles(linked, { 'local.json': '{"currency":"EUR"}' });
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 0);
});

test('an old ignored report cannot replace the output of this run or explain a second failure', async (t) => {
  const world = verifyWorld(
    t,
    {
      schemaVersion: 7,
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    },
    {
      ...PROJECT,
      '.gitignore': 'out/\n.temrax/\n',
      'report.mjs': 'export function report() {}\n',
      'test/a.test.mjs': `import test from 'node:test';
import { readFileSync } from 'node:fs';
import { report } from '../report.mjs';
test('writes a report', () => {
  report();
  readFileSync('out/report.json');
});
test('checks tax', () => { throw Error('wrong tax'); });
`,
    },
  );
  const linked = join(world.root, 'linked');
  git(world.repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(world.repository, { 'out/report.json': '{"stale":true}' });
  const args = ['--repository', linked, '--git', gitPath()];
  assert.equal(await run(['verify', 'check', ...args], world.host), 1);
  const check = world.line().commands[0];
  assert.equal(check.cases.failed, 2);
  assert.match(check.hint, /check whether they already fail/u);
  assert.equal(await run(['verify', 'run', ...args, '--base', world.base], world.host), 1);
  const answer = world.line();
  assert.equal(answer.reason, 'red_evidence');
  assert.match(answer.hint, /Repair the cause, commit, push and run Temrax again\./u);
  assert.match(JSON.stringify(answer.failures), /wrong tax/u);
  for (const hint of [check.hint, answer.hint]) {
    assert.ok(hint.includes(join('out', 'report.json')), hint);
    assert.match(hint, /the run must create it/u);
    assert.match(hint, /Do not copy it from another checkout/u);
    assert.match(hint, /If this file comes from .*setup/u);
  }
  assert.equal(existsSync(join(linked, 'out/report.json')), false);
});

test('only one unambiguous missing name within the checkout qualifies', (t) => {
  const { repository, root } = commandWorld(
    t,
    { '.gitignore': 'build/\n' },
    configuration([command()]),
  );
  const linked = join(root, 'change');
  git(repository, ['worktree', 'add', '--quiet', '--detach', linked, 'HEAD']);
  writeFiles(repository, { 'build/password.txt': 'invented' });
  const hint = (reason: string) =>
    worktreeSetup({ repository: linked, git: gitPath() }, 'build', [{ name: 'example', reason }]);
  const missing = "FileNotFoundError: [Errno 2] No such file or directory: 'password.txt'";
  assert.match(hint(missing) ?? '', /password\.txt/u);
  writeFiles(repository, { 'build/cart': 'different' });
  assert.equal(hint("ENOENT: no such file or directory, open 'cart's local.json'"), undefined);
  const node = "ENOENT: no such file or directory, open 'cart'";
  assert.match(hint('[Error [ERR_TEST_FAILURE]: ' + node + '] {') ?? '', /cart/u);
  assert.equal(hint(node + '] {\n' + missing), undefined);
  assert.equal(hint(node + '] extra'), undefined);
  assert.equal(hint("ENOENT: no such file or directory, open 'cart's local.json'] {"), undefined);
  assert.equal(
    hint("FileNotFoundError: [Errno 2] No such file or directory: 'cart's local.json'"),
    undefined,
  );
  assert.equal(hint('open("password.txt")'), undefined);
  assert.equal(hint(missing + '\njava.nio.file.NoSuchFileException: other.txt'), undefined);
  assert.equal(
    hint('java.nio.file.NoSuchFileException: ' + join(repository, 'build', 'password.txt')),
    undefined,
  );
  writeFiles(linked, { 'build/password.txt': 'present' });
  assert.equal(hint(missing), undefined);
});
