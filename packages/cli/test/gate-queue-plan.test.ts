// `temrax gate queue-plan`, job P of the queue run (stage 1b, row M7.6a): without a confirmation it
// plans nothing; with the architect's confirmation of the predicted merge it plans the group commit
// from a read-only work tree, on the confirmed base and tree, and writes P's artifact folder for V.
// V runs the candidate steps through the supervisor. Invented values.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { judgePreliminary } from '@temrax/gate';
import { recordDigest, repositoryHead } from '@temrax/verify';
import { projectText } from '../../gate/test/support/world.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { parseCiRecord } from '@temrax/schema/ci';
import { parseRecordTips } from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { entry, queueAnswer, queuePlatform } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import { queueWorld } from './support/queue-world.ts';
import type { VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';

const REPOSITORY = 'toy-owner/toy-repo';
const WORKFLOW_REF = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main';

/**
 * Use a fixed checkout for the queue fixture. Real Git line-ending conversions and
 * conflicting settings are exercised separately by the verification run tests.
 */
const plainGit = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
/** V's own clone of the toy repository at the group commit. */
function cloneAt(world: VerifyWorld, folder: string, commit: string): void {
  execFileSync(gitPath(), ['clone', '--quiet', '--no-local', world.repository, folder], {
    env: plainGit,
  });
  execFileSync(gitPath(), ['-C', folder, 'checkout', '--quiet', '--detach', commit], {
    env: plainGit,
  });
}

const git = (world: VerifyWorld, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8' }).trim();

/** The group commit the queue forms for `head` on `base`: the merge's tree, one parent. */
function groupCommitOn(
  world: VerifyWorld,
  base: string,
  head: string,
): { group: string; tree: string } {
  const tree = git(world, 'merge-tree', '--write-tree', base, head).split('\n')[0]!;
  const group = git(
    world,
    '-c',
    'user.name=Toy Queue',
    '-c',
    'user.email=queue@example.invalid',
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    'Toy group',
  );
  return { group, tree };
}

/** The group commit the queue forms: the merge's tree on the base, one parent (a squash). */
function groupCommit(world: VerifyWorld, head: string): { group: string; tree: string } {
  return groupCommitOn(world, world.base, head);
}

function planLine(world: VerifyWorld, head: string, group: string, out: string): string[] {
  return [
    'gate',
    'queue-plan',
    '--repository',
    world.repository,
    '--repository-name',
    REPOSITORY,
    '--pull-request',
    '7',
    '--base',
    world.base,
    '--head',
    head,
    '--group',
    group,
    '--run-id',
    '4711',
    '--attempt',
    '1',
    '--workflow-ref',
    WORKFLOW_REF,
    '--workflow-sha',
    world.base,
    '--pin-tag',
    'pin-12',
    '--pin-commit',
    world.base,
    '--out',
    out,
    '--git',
    gitPath(),
  ];
}
// A single-user repository with no published approvals.
// One confirmed plan serves both the manifest checks and the first run. The moved-base cases write only to a copy of its repository.
async function planWithoutApproval(t: test.TestContext) {
  const world = queueWorld(t);
  const head = world.candidate;
  const { group, tree } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
  const out = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.passed);
  return { world, head, group, tree, out, answer: world.line() };
}

let planned: Awaited<ReturnType<typeof planWithoutApproval>>;
before(async (t) => {
  assert.ok('after' in t);
  planned = await planWithoutApproval(t);
});

test('a partitioned plan uses the commit without a tag and still requires the full commit', async (t) => {
  const world = queueWorld(t);
  const head = world.candidate;
  const { group } = groupCommit(world, head);
  const out = join(world.root, 'parts');
  const args = planLine(world, head, group, out);
  args.splice(args.indexOf('--pin-tag'), 2, '--parts');
  const missing = [...args];
  missing.splice(missing.indexOf('--pin-commit'), 2);
  assert.equal(await run(missing, world.host), EXIT.refused);
  assert.equal(await run(args, world.host), EXIT.passed, JSON.stringify(world.line()));
  const plan = parseCiRecord(readFileSync(join(out, 'manifest.json'), 'utf8'), 'ci-verify-plan');
  assert.equal(plan.schemaVersion, 2);
  assert.deepEqual(plan.pin, { commit: world.base });
});

test('the single-user queue plans the whole selection without any approval records', async () => {
  const { world, head, group, tree, out, answer } = planned;
  assert.equal(answer.outcome, 'planned', JSON.stringify(answer));
  assert.equal(answer.path, 'correspondence');
  assert.equal(answer.selection, 'full');
  assert.equal('confirmation' in answer, false);
  const manifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.deepEqual(manifest.subject, { base: world.base, head, group, tree, pullRequest: 7 });
  assert.equal(manifest.binding.head, group);
  assert.equal(manifest.confirmation, manifest.binding.basePlan);
  const original = parseVerifyRecord(
    readFileSync(join(out, 'evidence', manifest.binding.basePlan), 'utf8'),
    'base-plan',
  );
  assert.deepEqual(manifest.obligations, original.steps.map((s) => s.id).sort());
  assert.deepEqual(manifest.groups, original.groups.map((g) => g.group).sort());
  assert.deepEqual(manifest.records, [manifest.binding.basePlan, manifest.binding.contract].sort());
  // Every carried record is a file under the digest of its bytes, and nothing else is there.
  const files = readdirSync(join(out, 'evidence')).sort();
  assert.deepEqual(files, manifest.records);
  for (const name of files)
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(out, 'evidence', name)))
        .digest('hex'),
      name,
    );
  // The folder exists now: a second plan into it is refused.
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.refused);
});

test('P and V use only the current plan and G keeps one snapshot across two groups', async (t) => {
  const world = queueWorld(t);
  const head = world.candidate;
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  // P.
  const planFolder = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, planFolder), world.host), EXIT.passed);
  const planDigest = world.line().manifest as string;
  // V, in a throwaway clone at the group commit.
  const checkout = join(world.root, 'v');
  cloneAt(world, checkout, group);
  const elsewhere = join(world.root, 'v-elsewhere');
  cpSync(checkout, elsewhere, { recursive: true });
  // Put a genuine host run at the same commit with the same repository contract
  // in this very checkout. The server must still produce its own dispatches.
  assert.equal(
    await run(
      ['verify', 'run', '--repository', checkout, '--git', gitPath(), '--base', world.base],
      world.host,
    ),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  const hostGreen = world.line().green;
  assert.match(hostGreen, /^[a-f0-9]{64}$/u);
  const vOut = join(world.root, 'v-artifact');
  const vRun = (repository: string, plan: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    repository,
    '--plan',
    plan,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  // Twins before the run: a checkout that is not the group commit; a plan record not under its digest.
  assert.equal(
    await run(vRun(world.repository, planFolder, join(world.root, 'v-wrong')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'checkout_mismatch');
  const tampered = join(world.root, 'plan-tampered');
  cpSync(planFolder, tampered, { recursive: true });
  const someRecord = readdirSync(join(tampered, 'evidence'))[0]!;
  writeFileSync(join(tampered, 'evidence', someRecord), '{}');
  assert.equal(
    await run(vRun(checkout, tampered, join(world.root, 'v-tampered')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'plan_unreadable');
  assert.equal(
    await run(vRun(checkout, planFolder, vOut), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().outcome, 'ran');
  const green = world.line().green as string;
  assert.notEqual(green, hostGreen);
  const ownGreen = parseVerifyRecord(
    readFileSync(join(vOut, 'evidence', green), 'utf8'),
    'green-record',
  );
  const prior = parseVerifyRecord(
    readFileSync(join(world.state, 'evidence', hostGreen.slice(0, 2), hostGreen), 'utf8'),
    'green-record',
  );
  assert.equal(prior.binding.tree, ownGreen.binding.tree);
  assert.equal(prior.binding.contract, ownGreen.binding.contract);
  assert.notEqual(prior.run, ownGreen.run);
  assert.ok(ownGreen.steps.length > 0);
  assert.deepEqual(
    ownGreen.steps.map((s) => s.step),
    prior.steps.map((s) => s.step),
  );
  for (const step of ownGreen.steps) {
    const record = parseVerifyRecord(
      readFileSync(join(vOut, 'evidence', step.record), 'utf8'),
      'step-record',
    );
    assert.equal(record.origin, 'fresh');
    assert.equal(record.run, ownGreen.run);
  }
  // Its twin: V in another environment than the one P's binding names. The server binds its own
  // profile, one for P and V: V's run checks it before any dispatch, blocks, and its manifest
  // names no green record.
  const otherHost: Host = {
    ...world.host,
    environment: {
      ...world.host.environment,
      ...(world.host.platform === 'win32' ? { OS: 'Toy_Other' } : { LANG: 'toy-other' }),
    },
  };
  const elsewhereOut = join(world.root, 'v-elsewhere-artifact');
  assert.equal(
    await run(vRun(elsewhere, planFolder, elsewhereOut), otherHost),
    EXIT.domainBlocked,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().outcome, 'failed');
  assert.equal(
    parseCiRecord(readFileSync(join(elsewhereOut, 'manifest.json'), 'utf8'), 'ci-verify-run').green,
    null,
  );
  // G, through the queue-run command: the toy repository is the remote; GitHub answers the queue
  // read and the run's artifact list with recorded answers, P's and V's folders as their archives.
  git(world, 'update-ref', `refs/heads/gh-readonly-queue/main/pr-7-${world.base}`, group);
  const zipOf = (folder: string) =>
    writeZip([
      { name: 'manifest.json', bytes: new Uint8Array(readFileSync(join(folder, 'manifest.json'))) },
      ...readdirSync(join(folder, 'evidence')).map((name) => ({
        name: `evidence/${name}`,
        bytes: new Uint8Array(readFileSync(join(folder, 'evidence', name))),
      })),
    ]);
  const archives: Record<string, Uint8Array> = { '11': zipOf(planFolder), '12': zipOf(vOut) };
  const listed = (name: string, id: string) => ({
    id: Number(id),
    name,
    size_in_bytes: archives[id]!.length,
    expired: false,
    workflow_run: { id: 4711, head_sha: group },
  });
  const listing = JSON.stringify({
    total_count: 2,
    artifacts: [listed('temrax-plan-1', '11'), listed('temrax-verify-1', '12')],
  });
  const queue = queuePlatform(() =>
    ok(
      queueAnswer(
        [
          entry({
            group: { commit: group, parents: [world.base] },
            base: world.base,
            pull: { number: 7, head },
          }),
        ],
        world.base,
      ),
    ),
  );
  const requests: string[] = [];
  const host: Host = {
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        const path = args.at(-1)!;
        if (path.endsWith('/actions/runs/4711/artifacts?per_page=100')) {
          requests.push('list');
          return { exit: 0, stdout: new TextEncoder().encode(listing) };
        }
        const zip = /\/actions\/artifacts\/([0-9]+)\/zip$/u.exec(path);
        if (zip !== null) {
          requests.push(`archive ${zip[1]}`);
          return { exit: 0, stdout: archives[zip[1]!]! };
        }
        return queue.runner.run(args, input, limit);
      },
    }),
  };
  const gLine = (digest: string, out: string, history = out + '-history') => [
    'gate',
    'queue-run',
    '--remote',
    world.repository,
    '--repository-name',
    REPOSITORY,
    '--base',
    world.base,
    '--group',
    group,
    '--run',
    '4711',
    '--attempt',
    '1',
    '--out',
    out,
    '--gh',
    join(world.root, 'gh-stand-in'),
    '--git',
    gitPath(),
    '--enforcing',
    'scripts/ci/',
    '--plan-digest',
    digest,
    '--workflow-ref',
    WORKFLOW_REF,
    '--workflow-sha',
    world.base,
    '--pin-tag',
    'pin-12',
    '--pin-commit',
    world.base,
    '--history-out',
    history,
  ];
  // The toy project's configuration is of version 4, so the gate's records check stops the run
  // before a decision (`configuration_unsupported`); G's judgement of V comes first and is
  // reported. How the decision counts it is the gate's queue run test (stage 1b).
  await run(gLine(planDigest, join(world.root, 'g')), host);
  const judged = world.line();
  assert.deepEqual(judged.verify, { status: 'verified', green }, JSON.stringify(judged));
  assert.deepEqual(requests, ['list', 'archive 11', 'list', 'archive 12']);
  // Its twin: a plan digest that is not P's binds no V.
  await run(gLine('f'.repeat(64), join(world.root, 'g-twin')), host);
  assert.deepEqual(world.line().verify, { status: 'refused', code: 'plan_missing' });
  // The artifact holds just the tips G observed.
  const firstHistory = join(world.root, 'g-history');
  const firstManifest = parseCiRecord(
    readFileSync(join(firstHistory, 'manifest.json'), 'utf8'),
    'ci-history-run',
  );
  assert.deepEqual(firstManifest.run, { id: '4711', attempt: 1 });
  assert.deepEqual(firstManifest.subject, { base: world.base, group });
  const firstTips = parseRecordTips(
    readFileSync(join(firstHistory, 'evidence', firstManifest.index), 'utf8'),
  );
  assert.equal(firstTips.repository, REPOSITORY);
  assert.deepEqual(firstManifest.records, [firstManifest.index]);
  assert.deepEqual(readdirSync(join(firstHistory, 'evidence')).sort(), firstManifest.records);

  // Run 2, after run 1 landed: its base is Q1, and the next pull request's head H2 changes a note
  // on it. Only G needs the previous snapshot.
  const base2 = group;
  const head2 = commitOnto(world, base2, { 'notes.md': 'A note.\n' });
  const { group: group2 } = groupCommitOn(world, base2, head2);
  git(world, 'update-ref', 'refs/heads/toy-head-two', head2);
  git(world, 'update-ref', 'refs/heads/toy-group-two', group2);
  archives['13'] = zipOf(firstHistory);
  const runObject = (id: number, headSha: string) => ({
    id,
    repository: { full_name: REPOSITORY },
    path: '.github/workflows/queue-gate.yml',
    event: 'merge_group',
    head_sha: headSha,
    head_branch: `gh-readonly-queue/main/pr-7-${world.base}`,
    display_title: 'Toy group',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    workflow_url: `https://api.github.com/repos/${REPOSITORY}/actions/required_workflows/77`,
  });
  const listedFor = (name: string, id: string, runId: number, headSha: string) => ({
    id: Number(id),
    name,
    size_in_bytes: archives[id]!.length,
    expired: false,
    workflow_run: { id: runId, head_sha: headSha },
  });
  const plan2Folder = join(world.root, 'plan2');
  const v2Out = join(world.root, 'v2-artifact');
  const checkout2 = join(world.root, 'v2');
  const queue2 = queuePlatform(() =>
    ok(
      queueAnswer(
        [
          entry({
            group: { commit: group2, parents: [base2] },
            base: base2,
            pull: { number: 7, head: head2 },
          }),
        ],
        base2,
      ),
    ),
  );
  const host2: Host = {
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        const path = args.at(-1)!;
        const json = (value: unknown) => ({
          exit: 0,
          stdout: new TextEncoder().encode(JSON.stringify(value)),
        });
        if (path.endsWith(`/actions/runs?event=merge_group&head_sha=${base2}&per_page=100`))
          return json({ total_count: 1, workflow_runs: [runObject(4711, base2)] });
        // Both runs use the same required workflow.
        if (path.endsWith(`/actions/runs?event=merge_group&head_sha=${group2}&per_page=100`))
          return json({
            total_count: 1,
            workflow_runs: [
              { ...runObject(4712, group2), status: 'in_progress', conclusion: null },
            ],
          });
        if (path.endsWith('/actions/runs/4711/artifacts?per_page=100'))
          return json({
            total_count: 3,
            artifacts: [
              listedFor('temrax-plan-1', '11', 4711, base2),
              listedFor('temrax-verify-1', '12', 4711, base2),
              listedFor('temrax-history-1', '13', 4711, base2),
            ],
          });
        if (path.endsWith('/actions/runs/4712/artifacts?per_page=100'))
          return json({
            total_count: 2,
            artifacts: [
              listedFor('temrax-plan-1', '21', 4712, group2),
              listedFor('temrax-verify-1', '22', 4712, group2),
            ],
          });
        const zip = /\/actions\/artifacts\/([0-9]+)\/zip$/u.exec(path);
        if (zip !== null) return { exit: 0, stdout: archives[zip[1]!]! };
        return queue2.runner.run(args, input, limit);
      },
    }),
  };
  const p2 = planLine(world, head2, group2, plan2Folder);
  p2[p2.indexOf('--base') + 1] = base2;
  p2[p2.indexOf('--run-id') + 1] = '4712';
  p2[p2.indexOf('--workflow-sha') + 1] = base2;
  p2.push('--gh', join(world.root, 'gh-stand-in'));
  assert.equal(await run(p2, host2), EXIT.passed, JSON.stringify(world.line()));
  const planned2 = world.line();
  assert.equal(planned2.path, 'correspondence');
  assert.equal('history' in planned2, false);
  const carriedKinds = readdirSync(join(plan2Folder, 'evidence'))
    .map((name) => JSON.parse(readFileSync(join(plan2Folder, 'evidence', name), 'utf8')).kind)
    .sort();
  for (const kind of [
    'history-index',
    'record-tips',
    'green-record',
    'step-record',
    'dispatch',
    'ci-history-run',
  ])
    assert.ok(!carriedKinds.includes(kind), kind);
  cloneAt(world, checkout2, group2);
  assert.equal(
    await run(vRun(checkout2, plan2Folder, v2Out), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  const green2 = world.line().green as string;
  archives['21'] = zipOf(plan2Folder);
  archives['22'] = zipOf(v2Out);
  const g2 = gLine(planned2.manifest as string, join(world.root, 'g2'));
  g2[g2.indexOf('--base') + 1] = base2;
  g2[g2.indexOf('--group') + 1] = group2;
  g2[g2.indexOf('--run') + 1] = '4712';
  g2[g2.indexOf('--workflow-sha') + 1] = base2;
  await run(g2, host2);
  assert.deepEqual(world.line().verify, { status: 'verified', green: green2 });
  const secondManifest = parseCiRecord(
    readFileSync(join(world.root, 'g2-history', 'manifest.json'), 'utf8'),
    'ci-history-run',
  );
  const secondTips = parseRecordTips(
    readFileSync(join(world.root, 'g2-history', 'evidence', secondManifest.index), 'utf8'),
  );
  assert.equal(secondTips.repository, REPOSITORY);
  assert.deepEqual(secondManifest.records, [secondManifest.index]);
});

let indexCount = 0;
/** A commit on `parent` with `files` added or replaced, written through a scratch index. */
function commitOnto(world: VerifyWorld, parent: string, files: Record<string, string>): string {
  const index = join(world.root, `index-${parent.slice(0, 7)}-${(indexCount += 1)}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const run = (args: string[], input?: string) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], {
      encoding: 'utf8',
      env,
      ...(input === undefined ? {} : { input }),
    }).trim();
  run(['read-tree', parent]);
  for (const [path, text] of Object.entries(files)) {
    const blob = run(['hash-object', '-w', '--stdin'], text);
    run(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const tree = run(['write-tree']);
  return run([
    '-c',
    'user.name=Toy Base',
    '-c',
    'user.email=base@example.invalid',
    'commit-tree',
    tree,
    '-p',
    parent,
    '-m',
    'Toy base with checks',
  ]);
}

test('a version change plans only release consistency in the project queue, never in another repository or with extra code', async (t) => {
  const config = projectText({
    version: 9,
    required: [{ role: 'review', paths: ['packages/cli/'] }],
    extra: {
      operation: { mode: 'single-user' },
      qa: { required: [{ role: 'qa', paths: ['packages/cli/'] }] },
    },
  });
  const fixture = queueWorld(t, JSON.parse(config));
  const check = 'scripts/test/release-version.test.ts';
  const manifests = (version: string) => {
    const files: Record<string, string> = {};
    for (const folder of ['cli', ...Array.from({ length: 24 }, (_, i) => 'part-' + i)]) {
      const manifest =
        folder === 'cli'
          ? { name: 'temrax', version, dependencies: { '@temrax/part-0': 'workspace:' + version } }
          : { name: '@temrax/' + folder, version };
      files['packages/' + folder + '/package.json'] = JSON.stringify(manifest, null, 2) + '\n';
    }
    files['pnpm-lock.yaml'] = '        specifier: workspace:' + version + '\n';
    return files;
  };
  const base = commitOnto(fixture, fixture.candidate, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test "test/*.test.mjs" "scripts/test/*.test.ts"' },
    }),
    [check]: "import test from 'node:test'; test('release',()=>{});\n",
    'CHANGELOG.md': '## 3.0.0\n',
    ...manifests('3.0.0'),
  });
  const world = { ...fixture, base };
  const pure = commitOnto(world, base, {
    'CHANGELOG.md': '## 3.0.1\n\nFix.\n\n## 3.0.0\n',
    ...manifests('3.0.1'),
  });
  const mixed = commitOnto(world, pure, { 'example.ts': 'export const example=3;\n' });
  for (const [name, repo, head] of [
    ['patch', 'temrax/temrax', pure],
    ['mixed', 'temrax/temrax', mixed],
    ['other', REPOSITORY, pure],
  ] as const) {
    const { group } = groupCommit(world, head);
    const judged = await judgePreliminary({
      git: { repository: world.repository, git: gitPath() },
      subject: { repository: repo, pullRequest: 7, base, head, merge: group },
      contract: recordDigest(repositoryHead()),
      green: null,
      verification: null,
      viewOf: async () => assert.fail('no review records'),
    });
    assert.equal(judged.status, 'judged', JSON.stringify(judged));
    assert.deepEqual(
      judged.judgement.required.assignments.map((a) => a.role).sort(),
      name === 'patch' ? [] : ['qa', 'review'],
      name,
    );
    assert.ok(judged.judgement.reasons.some((r) => r.code === 'verify_missing'));
    const out = join(world.root, 'plan-' + name);
    const args = planLine(world, head, group, out).map((arg) => arg.replace(REPOSITORY, repo));
    args.splice(args.indexOf('--pin-tag'), 2, '--parts');
    assert.equal(await run(args, world.host), EXIT.passed, JSON.stringify(world.line()));
    const manifest = parseCiRecord(
      readFileSync(join(out, 'manifest.json'), 'utf8'),
      'ci-verify-plan',
    );
    assert.equal(manifest.schemaVersion, 2);
    const original = parseVerifyRecord(
      readFileSync(join(out, 'evidence', manifest.binding.basePlan), 'utf8'),
      'base-plan',
    );
    const members = original.steps.flatMap((step) => step.members).sort();
    assert.deepEqual(members, name === 'patch' ? [check] : [check, 'test/a.test.mjs'], name);
    if (name !== 'patch') continue;
    git(world, 'update-ref', 'refs/heads/toy-release', group);
    // V must bind the same single release test in both the partitioned and direct runner.
    const checkout = join(world.root, 'version-checkout');
    cloneAt(world, checkout, group);
    const direct = join(world.root, 'plan-direct');
    const single = planLine(world, head, group, direct).map((arg) => arg.replace(REPOSITORY, repo));
    assert.equal(await run(single, world.host), EXIT.passed, JSON.stringify(world.line()));
    assert.equal(manifest.parts.length, 1);
    const part = manifest.parts[0]!;
    const assignment = [
      '--plan-digest',
      createHash('sha256')
        .update(readFileSync(join(out, 'manifest.json')))
        .digest('hex'),
      '--part',
      String(part.index),
      '--parts',
      '1',
      ...part.tools.flatMap((tool) => [
        '--part-tool',
        tool.name + '@' + tool.version + ':' + tool.digest,
      ]),
    ];
    for (const [plan, extra] of [
      [direct, []],
      [out, assignment],
    ] as const) {
      const verify = [
        'verify',
        'queue-run',
        '--repository',
        checkout,
        '--plan',
        plan,
        '--out',
        plan + '-result',
        '--attempt',
        '1',
        '--git',
        gitPath(),
        ...extra,
      ];
      assert.equal(await run(verify, world.host), EXIT.passed, JSON.stringify(world.line()));
      assert.equal(world.line().outcome, 'ran');
    }
  }
  const teamBase = commitOnto(world, base, {
    'temrax.config.json': JSON.stringify({ ...JSON.parse(config), ...teamProject }),
  });
  const teamHead = commitOnto(world, teamBase, {
    'CHANGELOG.md': '## 3.0.1\n\nFix.\n\n## 3.0.0\n',
    ...manifests('3.0.1'),
  });
  const team = await judgePreliminary({
    git: { repository: world.repository, git: gitPath() },
    subject: {
      repository: 'temrax/temrax',
      pullRequest: 7,
      base: teamBase,
      head: teamHead,
      merge: groupCommitOn(world, teamBase, teamHead).group,
    },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: async () => assert.fail('no review records'),
  });
  assert.equal(team.status, 'judged', JSON.stringify(team));
  assert.deepEqual(team.judgement.required.assignments.map((a) => a.role).sort(), ['qa', 'review']);
});

test('P plans a base whose checks need project tools without node_modules; without a lockfile it names why', async () => {
  const { world: source, head } = planned;
  const world = { ...source, repository: join(source.root, 'moving-base') };
  cpSync(source.repository, world.repository, { recursive: true });
  // The base moves on: its configuration asks for the type check. P installs nothing, so its
  // read-only tree holds no node_modules; since row M7.6n the compiler is named by its identity in
  // the lockfile, read as data.
  const withChecks = {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 4,
      evidence: { stack: { adapter: 'node', checks: ['typecheck'] } },
    }),
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
    'src/a.ts': 'export const a = 1;\n',
  };
  const planOn = async (files: Record<string, string>, name: string) => {
    const moved = commitOnto(world, world.base, files);
    const { group } = groupCommitOn(world, moved, head);
    const out = join(world.root, name);
    const line = planLine(world, head, group, out);
    line[line.indexOf('--base') + 1] = moved;
    const exit = await run(line, world.host);
    return { answer: world.line(), out, exit };
  };
  // Without a lockfile the compiler's identity is unknown, never an empty plan: P names the check
  // the adapter could not plan and why, writes nothing, and verify stays missing.
  const unknown = await planOn(withChecks, 'plan-without-lockfile');
  assert.equal(unknown.exit, EXIT.domainBlocked);
  assert.equal(unknown.answer.outcome, 'unplanned');
  assert.equal(unknown.answer.reason, 'adapter_refused', JSON.stringify(unknown.answer));
  assert.deepEqual(unknown.answer.checks, { reason: 'launcher_unknown', target: 'pnpm-lock.yaml' });
  assert.equal(existsSync(unknown.out), false);
  // Its twin: the same base with its lockfile gets past the adapter, still without node_modules;
  // P selects the checks required by the new base.
  const named = await planOn(
    { ...withChecks, 'pnpm-lock.yaml': lockfileOf({ ...compilerStandIn('7.0.2', null) }) },
    'plan-with-lockfile',
  );
  assert.equal(named.exit, EXIT.passed, JSON.stringify(named.answer));
  assert.equal(named.answer.selection, 'full');
  assert.equal(named.answer.checks, undefined);
});

/**
 * A stand-in of the TypeScript compiler as an install writes it: its manifest at `version` and a
 * `tsc` launcher that, when Node runs it, writes `mark` (when given) and exits 0.
 */
function compilerStandIn(version: string, mark: string | null): Record<string, string> {
  return {
    'node_modules/typescript/package.json': JSON.stringify({
      name: 'typescript',
      version,
      bin: { tsc: './bin/tsc' },
    }),
    'node_modules/typescript/bin/tsc':
      mark === null ? '' : `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'ran');\n`,
  };
}

test('P names the compiler by identity and runs nothing; V binds the installed one and runs it, or names why not', async (t) => {
  const marks = (world: VerifyWorld) => join(world.root, 'marks');
  // The base requires the type check; the candidate holds a TypeScript configuration, its lockfile,
  // and an install hook and a pnpm hook that would each leave a mark if anything ran them.
  const lockfile = lockfileOf(compilerStandIn('7.0.2', null));
  const world = queueWorld(
    t,
    { schemaVersion: 4, evidence: { stack: { adapter: 'node', checks: ['typecheck'] } } },
    {
      'package.json': JSON.stringify({
        scripts: {
          test: 'node --test "test/*.test.mjs"',
          postinstall: "node -e \"require('node:fs').writeFileSync('post', '')\"",
        },
      }),
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n",
      '.gitignore': '.temrax/\nnode_modules/\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, noEmit: true } }),
      'src/a.ts': 'export const a = 1;\n',
      'pnpm-lock.yaml': lockfile,
      '.pnpmfile.cjs':
        "require('node:fs').writeFileSync('pnpmfile-ran', '');\nmodule.exports = {};\n",
    },
  );
  mkdirSync(marks(world));
  const head = world.candidate;
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  // The confirming host has no installed workspace dependencies.
  const planFolder = join(world.root, 'plan');
  assert.equal(
    await run(planLine(world, head, group, planFolder), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().path, 'correspondence');
  // P's base plan names the type check's compiler by identity, never a launcher path.
  const plan = parseCiRecord(
    readFileSync(join(planFolder, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  const basePlan = parseVerifyRecord(
    readFileSync(join(planFolder, 'evidence', plan.binding.basePlan), 'utf8'),
    'base-plan',
  );
  const typecheck = basePlan.steps.find((step) => step.label === 'typecheck')!;
  assert.match(typecheck.command.tool, /^pkg-[0-9a-f]{48}$/u);
  assert.ok(!typecheck.command.args.some((arg) => arg.includes('node_modules')));
  // P stays clean: no hook of the group commit ran, nothing was installed, no mark anywhere.
  for (const folder of [world.repository, world.root, planFolder])
    for (const mark of ['post', 'pnpmfile-ran'])
      assert.equal(existsSync(join(folder, mark)), false, join(folder, mark));
  assert.deepEqual(readdirSync(marks(world)), []);

  // V installs (here: writes the stand-in and pnpm's record of it) and runs.
  const vRun = (checkout: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    checkout,
    '--plan',
    planFolder,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  const pristine = join(world.root, 'v-pristine');
  cloneAt(world, pristine, group);
  const installed = (name: string, files: Record<string, string>) => {
    const checkout = join(world.root, name);
    cpSync(pristine, checkout, { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(checkout, path, '..'), { recursive: true });
      writeFileSync(join(checkout, path), text);
    }
    return checkout;
  };
  const ran = join(marks(world), 'tsc-ran');
  const good = installed('v', {
    ...compilerStandIn('7.0.2', ran),
    'node_modules/.pnpm/lock.yaml': lockfile,
  });
  assert.equal(
    await run(vRun(good, join(world.root, 'v-out')), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  // The bound launcher ran: the step's own command, with the project's Node.
  assert.equal(readFileSync(ran, 'utf8'), 'ran');
  // Twins: another installed version, another recorded integrity, no launcher installed. Each
  // leaves the type check unbound: V fails and names why, and nothing ran.
  const other = lockfileOf(compilerStandIn('7.0.2', null)).replace(/sha512-[^}]+/u, 'sha512-AAAA');
  for (const [name, files, outcome] of [
    [
      'v-version',
      { ...compilerStandIn('7.0.1', ran), 'node_modules/.pnpm/lock.yaml': lockfile },
      'version_mismatch',
    ],
    [
      'v-integrity',
      { ...compilerStandIn('7.0.2', ran), 'node_modules/.pnpm/lock.yaml': other },
      'integrity_mismatch',
    ],
    ['v-missing', { 'node_modules/.pnpm/lock.yaml': lockfile }, 'missing'],
  ] as const) {
    rmSync(ran, { force: true });
    const checkout = installed(name, files);
    assert.equal(
      await run(vRun(checkout, join(world.root, `${name}-out`)), world.host),
      EXIT.domainBlocked,
      JSON.stringify(world.line()),
    );
    const answer = world.line();
    assert.equal(answer.outcome, 'failed', name);
    assert.deepEqual(
      answer.run.launchers.map((entry: { outcome: string }) => entry.outcome),
      [outcome],
      JSON.stringify(answer),
    );
    assert.equal(existsSync(ran), false, name);
  }
});

test('V verifies a first run without historical counts', async () => {
  const { world, group, out: planFolder, answer: plan } = planned;
  assert.equal('history' in plan, false);
  const checkout = join(world.root, 'v');
  cloneAt(world, checkout, group);
  const out = join(world.root, 'v-artifact');
  const line = [
    'verify',
    'queue-run',
    '--repository',
    checkout,
    '--plan',
    planFolder,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  assert.equal(await run(line, world.host), EXIT.passed, JSON.stringify(world.line()));
  const answer = world.line();
  assert.equal(answer.outcome, 'ran');
  const manifest = parseCiRecord(readFileSync(join(out, 'manifest.json'), 'utf8'), 'ci-verify-run');
  assert.ok(manifest.green);
  assert.equal(manifest.green, answer.green);
  assert.ok(manifest.records.length > 0);
});
