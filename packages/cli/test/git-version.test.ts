// A Git that is too old for a project is named with its version, and a call of Git that failed never
// looks like a fault of the plan. The older Git is a small script before the real one: it has no
// `--attr-source`, as every Git before 2.41, and says which version it is.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { gitCure, tooOld } from '../src/git-version.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  PASSED,
  type Files,
} from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const SENTENCE = 'Temrax needs Git 2.41 or newer; this is 2.39.5.';
const NO_SCRIPT = process.platform === 'win32' && 'Windows starts no script in the place of Git';

function olderGit(folder: string): string {
  const file = join(folder, 'older-git');
  const text = `#!/bin/sh
for word in "$@"; do
  case "$word" in
    --version) echo 'git version 2.39.5'; exit 0;;
    --attr-source=*) echo "unknown option: $word" >&2; exit 129;;
  esac
done
exec '${gitPath()}' "$@"
`;
  writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/** Its file has other line ends in the checkout than in the commit. */
const WITH_CRLF: Files = { '.gitattributes': '*.txt text eol=crlf\n', 'notes.txt': 'one\r\n' };

test('only a version before 2.41 is too old', () => {
  for (const [answer, old] of [
    ['git version 2.34.1', '2.34.1'],
    ['git version 2.39.5 (Apple Git-154)', '2.39.5'],
    ['git version 2.40.4', '2.40.4'],
    ['git version 1.99.0', '1.99.0'],
    ['git version 2.41.0', null],
    ['git version 2.50.1.windows.1', null],
    ['git version 3.0.0', null],
    ['something else', null],
  ] as const)
    assert.equal(tooOld(answer), old, answer);
  // A failure of a Git that is new enough has another cause.
  assert.match(gitCure(gitPath()), /^Git ended with an error\. Run "git fsck"/u);
});

test(
  'a project that needs a newer Git hears so from verify, deliver and doctor',
  { skip: NO_SCRIPT },
  async (t: TestContext) => {
    const tool = JSON.stringify({ write: { 'target/a.xml': PASSED } });
    const verify = async (files: Files, older: boolean) => {
      const world = commandWorld(t, { 'plan.json': tool, ...files }, configuration([command()]));
      const program = older ? olderGit(world.root) : gitPath();
      const place = ['--repository', world.repository, '--base', world.base, '--git', program];
      const exit = await run(['verify', 'run', ...place], world.host);
      return { exit, line: JSON.parse(world.lines.at(-1)!) };
    };
    const { exit, line } = await verify(WITH_CRLF, true);
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
    assert.deepEqual([line.reason, line.hint, line.green], ['git_failed', SENTENCE, null]);
    // The format of the kept result has no such reason and names none that is wrong.
    assert.equal(JSON.parse(readFileSync(line.resultFile, 'utf8')).reason, 'interrupted');
    // The twins: a newer Git, and the older one in a project that does not need more.
    assert.equal((await verify(WITH_CRLF, false)).exit, EXIT.passed);
    assert.equal((await verify({}, true)).exit, EXIT.passed);

    const { world, hostFor, row, service } = await setup(t);
    row.head = commitAll(world.work, WITH_CRLF);
    git(world.work, ['checkout', '--quiet', '--', '.']);
    const host = hostFor([row]);
    const target = await project(host, world.work, gitPath());
    const repo = { ...target.repo, git: olderGit(world.world.root) };
    assert.equal(await deliverProject(host, { ...target, repo }), EXIT.domainBlocked);
    const { reason, hint } = world.last();
    assert.deepEqual([reason, hint], ['git_failed', SENTENCE]);
    assert.deepEqual(service.advances(), []);
  },
);

test('doctor names a Git that is too old', { skip: NO_SCRIPT }, async (t) => {
  const { root, host, lines } = makeHost(t);
  const checked = async (program: string) => {
    const exit = await run(['doctor', '--git', program], host);
    const { checks, operatorSteps } = JSON.parse(lines.at(-1)!);
    const { status, reason } = checks.find(({ id }: { id: string }) => id === 'git');
    return { exit, status, reason, named: operatorSteps.includes(SENTENCE) };
  };
  assert.deepEqual(await checked(olderGit(root)), {
    ...{ exit: EXIT.domainBlocked, status: 'blocked' },
    ...{ reason: 'git_too_old', named: true },
  });
  assert.deepEqual(await checked(gitPath()), {
    ...{ exit: EXIT.passed, status: 'passed' },
    ...{ reason: null, named: false },
  });
});
