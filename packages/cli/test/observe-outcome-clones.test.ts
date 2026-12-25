// Clone, fork and explicit router-result folder scoping in `temrax observe`.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { GITHUB, keepAnother, reviewed, STRANGER } from './support/observe-outcome.ts';
import { git as gitIn, NAME as REVIEWED_IN, PULL as REVIEWED } from './support/review-platform.ts';

test('a fork that holds the same reviewed commit does not count the review', async (t) => {
  const { collected, cloneTo } = await reviewed(t);
  const fork = cloneTo('fork', `${GITHUB}toy-fork/toy-repo.git`);
  assert.deepEqual((await collected([], fork)).counts, [0, 0, 0]);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
});

test('clones whose folders differ only in case are two projects where the volume keeps case', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-case-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [one, other] = [join(root, 'Project'), join(root, 'project')];
  gitIn(root, ['init', '--quiet', one]);
  // The volume decides, not the platform. Where it folds case, both spellings name one clone.
  const folded = existsSync(other);
  if (!folded) gitIn(root, ['init', '--quiet', other]);
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const kept = JSON.stringify(await projectIdentity(platform, one));
    assert.equal(namesProject(kept, await projectIdentity(platform, one)), true);
    assert.equal(namesProject(kept, await projectIdentity(platform, other)), folded, platform);
  }
});

test('the clones of one repository count the reviews of all, a renamed one still its own', async (t) => {
  const { p, repository, collected, cloneTo } = await reviewed(t);
  // The name of a GitHub repository has no case.
  const second = cloneTo('second', `git@github.com:${REVIEWED_IN.toUpperCase()}.git`);
  const args = p.args('run').map((value) => (value === repository ? second : value));
  assert.equal(await run(args, p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual((await collected([], second)).counts, [2, 0, 2]);
  assert.deepEqual((await collected()).counts, [2, 0, 2]);
  gitIn(repository, ['remote', 'set-url', 'origin', `${GITHUB}toy-org/new-name`]);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
});

test('without a GitHub origin a review counts in the clone that ran it, and in no other', async (t) => {
  const { collected, cloneTo, own } = await reviewed(t, null);
  // `temrax route` takes no repository name, so its copy can lack one. No name is not the same name.
  const nameless = { ...STRANGER, name: null };
  keepAnother(own, readdirSync(own)[0]!, null, nameless);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
  assert.deepEqual((await collected([], cloneTo('second', null))).counts, [0, 0, 0]);
});

test('naming the folder of the kept results gives the same as naming nothing', async (t) => {
  const { p, collected, own } = await reviewed(t);
  const [job] = readdirSync(own);
  keepAnother(own, job!, null, STRANGER);
  keepAnother(own, job!, 'e'.repeat(40), STRANGER);
  const facts = ({ report }: Awaited<ReturnType<typeof collected>>) => [
    report.deliveries,
    report.run,
  ];
  const plain = await collected();
  assert.deepEqual(plain.counts, [1, 0, 1]);
  const unnamed = facts(plain);
  const both = (folder: string) => ['--router-results', folder, '--router-job-records', folder];
  const spellings = [
    ['--router-results', own],
    both(`${own}/../results/`),
    // The folder above holds nothing else, and what lies in the kept one keeps its rule.
    both(join(own, '..')),
    ...(p.host.platform === 'win32' ? [both(own.toUpperCase())] : []),
  ];
  for (const options of spellings)
    assert.deepEqual(facts(await collected(options)), unnamed, options.join(' '));
});

test('a role call beside the review does not stand for the cost of writing either', async (t) => {
  const { p, collected } = await reviewed(t);
  p.api.answer = 'finished\nNothing is missing.';
  assert.equal(await run(p.args('run', ['--operation', 'role']), p.host), EXIT.passed);
  const { counts, sentence } = await collected();
  assert.deepEqual(counts, [2, 0, 2]);
  assert.match(sentence!, /; the cost of writing 1 change is unknown[;)]/u);
});

test('folders that the call names replace the kept results', async (t) => {
  const { p, collected } = await reviewed(t);
  const named = join(p.world.root, 'no-results');
  mkdirSync(named);
  const options = ['--router-results', named, '--router-job-records', named];
  const { report } = await collected(options);
  const read = report.run!.sources.filter((source) => source.adapter.startsWith('router-'));
  assert.deepEqual(
    read.map((source) => [source.adapter, source.read]),
    [
      ['router-job-record', 0],
      ['router-result', 0],
    ],
  );
  assert.deepEqual(
    report.deliveries.map(({ delivery, cost }) => [delivery, cost.valued]),
    [[String(REVIEWED), 0]],
  );
});
