// A Git that is too old for a project is named with its version, and a call of Git that failed never
// looks like a fault of the plan. The older Git is a small script before the real one: it has no
// `--attr-source`, as every Git before 2.41, before 2.38 also no `merge-tree --write-tree`, and says
// which version it is.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { gitCure, tooOld } from '../src/git-version.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { gitExecutable } from '../src/settings.ts';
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

const WAY = process.platform === 'linux' ? ' Ubuntu gets one from ppa:git-core/ppa.' : '';
const sentence = (needed: string, version: string, file: string) =>
  `Temrax needs Git ${needed} or newer; this is ${version} (${file}).${WAY}`;
const NO_SCRIPT = process.platform === 'win32' && 'Windows starts no script in the place of Git';

function olderGit(folder: string, version = '2.40.9'): string {
  const file = join(folder, `git-${version}`);
  const text = `#!/bin/sh
for word in "$@"; do
  case "$word" in
    --version) echo 'git version ${version}'; exit 0;;
${Number(version.split('.')[1]) < 38 ? '    --write-tree) exit 129;;\n' : ''}    --attr-source=*) echo "unknown option: $word" >&2; exit 129;;
  esac
done
exec '${gitPath()}' "$@"
`;
  writeFileSync(file, text, { mode: 0o755 });
  return file;
}

/** Its file has other line ends in the checkout than in the commit. */
const WITH_CRLF: Files = { '.gitattributes': '*.txt text eol=crlf\n', 'notes.txt': 'one\r\n' };

test('a version is too old before the one that brought the command', () => {
  for (const [answer, old] of [
    ['git version 2.34.1', '2.34.1'],
    ['git version 2.39.5 (Apple Git-154)', '2.39.5'],
    ['git version 2.39.3 (Apple Git-146)', '2.39.3'],
    ['git version 2.40.9', '2.40.9'],
    ['git version 1.99.0', '1.99.0'],
    ['git version 2.41.0', null],
    ['git version 2.41.0.windows.1', null],
    ['git version 3.0.0', null],
    ['something else', null],
  ] as const)
    assert.equal(tooOld(answer, [2, 41]), old, answer);
  assert.equal(tooOld('git version 2.37.9', [2, 38]), '2.37.9');
  assert.equal(tooOld('git version 2.38.0', [2, 38]), null);
  // A number and no text: 9 is less than 38.
  assert.equal(tooOld('git version 2.9.5', [2, 38]), '2.9.5');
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
      return {
        exit,
        line: JSON.parse(world.lines.at(-1)!),
        text: sentence('2.41', '2.40.9', program),
      };
    };
    const { exit, line, text } = await verify(WITH_CRLF, true);
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
    assert.deepEqual([line.reason, line.hint, line.green], ['git_failed', text, null]);
    // The format of the kept result has no such reason and names none that is wrong.
    const kept = parseVerifyResult(readFileSync(line.resultFile, 'utf8'));
    assert.equal(kept.reason, 'interrupted');
    // The twins: a newer Git, and the older one in a project that does not need more.
    assert.equal((await verify(WITH_CRLF, false)).exit, EXIT.passed);
    assert.equal((await verify({}, true)).exit, EXIT.passed);

    const { world, hostFor, row, service, target: first } = await setup(t);
    // The older one delivers as well what does not need more.
    const enough = { ...first.repo, git: olderGit(world.world.root) };
    const landed = await deliverProject(hostFor([row]), { ...first, repo: enough });
    assert.equal(landed, EXIT.passed, JSON.stringify(world.last()));
    assert.equal(service.advances().length, 1);
    row.head = commitAll(world.work, WITH_CRLF);
    git(world.work, ['checkout', '--quiet', '--', '.']);
    const host = hostFor([row]);
    const target = await project(host, world.work, gitPath());
    const repo = { ...target.repo, git: olderGit(world.world.root) };
    assert.equal(await deliverProject(host, { ...target, repo }), EXIT.domainBlocked);
    const { reason, hint } = world.last();
    assert.deepEqual([reason, hint], ['git_failed', sentence('2.41', '2.40.9', repo.git)]);
    // Before 2.38 no delivery can land, so it is said before a test runs.
    const oldest = { ...repo, git: olderGit(world.world.root, '2.37.9') };
    const waiting = { ...host, execution: () => assert.fail('started a test') };
    await assert.rejects(deliverProject(waiting, { ...target, repo: oldest }), {
      code: 'git_failed',
      message: `The merge of main and this branch could not be computed: Git could not merge base and head. ${sentence('2.38', '2.37.9', oldest.git)}`,
    });
    // With a Git that is new enough the version is no cause.
    mkdirSync(join(world.work, '.git', 'info'), { recursive: true });
    writeFileSync(join(world.work, '.git', 'info', 'attributes'), '*.txt merge=union\n');
    await assert.rejects(deliverProject(waiting, target), {
      code: 'git_failed',
      message: /computed: the repository has attributes of its own\.$/u,
    });
    assert.equal(service.advances().length, 1);
  },
);

test('doctor looks at the Git that the other commands take', async (t) => {
  const { host, lines } = makeHost(t);
  await run(['doctor'], host);
  const { checks } = JSON.parse(lines.at(-1)!);
  const { status, detail } = checks.find(({ id }: { id: string }) => id === 'git');
  assert.deepEqual(
    [status, detail.executable],
    ['passed', gitExecutable(host, parseOptions([], {}))],
  );
});

test(
  'doctor blocks a Git that cannot deliver and names one that some projects cannot use',
  { skip: NO_SCRIPT },
  async (t) => {
    const { root, host, lines } = makeHost(t);
    const checked = async (program: string) => {
      const exit = await run(['doctor', '--git', program], host);
      const { checks, operatorSteps } = JSON.parse(lines.at(-1)!);
      const { status, reason } = checks.find(({ id }: { id: string }) => id === 'git');
      const [step = null] = operatorSteps.filter((text: string) => text.includes('needs Git'));
      return [exit, status, reason, step];
    };
    const [older, oldest] = [olderGit(root), olderGit(root, '2.37.9')];
    assert.deepEqual(await checked(oldest), [
      ...[EXIT.domainBlocked, 'blocked', 'git_too_old'],
      sentence('2.38', '2.37.9', oldest),
    ]);
    const only =
      'Only a project with other line ends in its checkout than in its commits needs it.';
    assert.deepEqual(await checked(older), [
      ...[EXIT.passed, 'passed', null],
      `${sentence('2.41', '2.40.9', older)} ${only}`,
    ]);
    const first = olderGit(root, '2.38.0');
    assert.deepEqual(await checked(first), [
      ...[EXIT.passed, 'passed', null],
      `${sentence('2.41', '2.38.0', first)} ${only}`,
    ]);
    assert.deepEqual(await checked(olderGit(root, '2.41.0')), [EXIT.passed, 'passed', null, null]);
    assert.deepEqual(await checked(gitPath()), [EXIT.passed, 'passed', null, null]);
  },
);
