// `temrax gate queue-plan`, job P of the queue run (stage 1b, row M7.6a): without a confirmation it
// plans nothing; with the architect's confirmation of the predicted merge it plans the group commit
// from a read-only work tree, on the confirmed base and tree, and writes P's artifact folder for V.
// The stack adapter runs through the supervisor: Linux only on the author's host. Invented values.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseCiRecord } from '@temrax/schema/ci';
import { gitGovernanceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { entry, queueAnswer, queuePlatform } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import { APPROVE, verifyWorld, type VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

const REPOSITORY = 'toy-owner/toy-repo';
/** The stop P answers for a check whose launcher only node_modules holds (row M7.6n lifts it). */
const LIMIT_REASON = 'adapter_refused';
const WORKFLOW_REF = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main';

/**
 * Git without system or global configuration, for V's clones. With the user's configuration Git for
 * Windows converts line ends on checkout (`core.autocrlf`), and verify, which takes the working
 * tree byte for byte, refuses the clone as dirty (`dirty_tree`, run reason `stale_plan`).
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

/** The group commit the queue forms: the merge's tree on the base, one parent (a squash). */
function groupCommit(world: VerifyWorld, head: string): { group: string; tree: string } {
  const tree = git(world, 'merge-tree', '--write-tree', world.base, head).split('\n')[0]!;
  const group = git(
    world,
    '-c',
    'user.name=Toy Queue',
    '-c',
    'user.email=queue@example.invalid',
    'commit-tree',
    tree,
    '-p',
    world.base,
    '-m',
    'Toy group',
  );
  return { group, tree };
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
    '--contract',
    world.contract,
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

test('queue-plan: no confirmation plans nothing; the confirmed head plans the group commit for V', async (t) => {
  const world = verifyWorld(t);
  const head = git(world, 'rev-parse', 'HEAD');
  const { group, tree } = groupCommit(world, head);
  // Before the confirmation: nothing to plan, nothing written.
  const early = join(world.root, 'plan-early');
  assert.equal(await run(planLine(world, head, group, early), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
  assert.equal(existsSync(early), false);
  // The architect confirms the predicted merge.
  const confirm = ['verify', 'confirm', ...world.shared(), '--head', head, ...APPROVE];
  assert.equal(await run(confirm, world.host), EXIT.passed);
  const confirmation = world.line().approval;
  // P plans the group commit: the confirmed base and tree, the confirmed groups.
  const out = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.passed);
  const answer = world.line();
  assert.equal(answer.outcome, 'planned', JSON.stringify(answer));
  assert.equal(answer.path, 'correspondence');
  assert.equal(answer.confirmation, confirmation);
  const manifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.deepEqual(manifest.subject, { base: world.base, head, group, tree, pullRequest: 7 });
  assert.equal(manifest.binding.head, group);
  assert.equal(manifest.confirmation, confirmation);
  assert.ok(manifest.obligations.length > 0);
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

test('queue run: P plans, V runs in its own checkout of the group commit, G judges V verified', async (t) => {
  const world = verifyWorld(t);
  const head = git(world, 'rev-parse', 'HEAD');
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  const confirm = ['verify', 'confirm', ...world.shared(), '--head', head, ...APPROVE];
  assert.equal(await run(confirm, world.host), EXIT.passed);
  // P.
  const planFolder = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, planFolder), world.host), EXIT.passed);
  const planDigest = world.line().manifest as string;
  // V, in a throwaway clone at the group commit.
  const checkout = join(world.root, 'v');
  cloneAt(world, checkout, group);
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
  // Its twin: V in another environment than the one P's binding names. The server binds its own
  // profile, one for P and V: V's run checks it before any dispatch, blocks, and its manifest
  // names no green record.
  const elsewhere = join(world.root, 'v-elsewhere');
  cloneAt(world, elsewhere, group);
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
  const records = { repository: world.repository, git: gitPath() };
  const plan = parseCiRecord(
    readFileSync(join(planFolder, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  // The operator's choice of the contract for H. The toy contract is a version-1 head, which the
  // published contract store does not take: the choice goes into its store directly, and the gate
  // reports the contract as unknown. Only the verify part of the decision is judged here.
  await gitGovernanceStore(records, 'contract-choice').add({
    schemaVersion: 1,
    kind: 'contract-choice',
    repository: REPOSITORY,
    pullRequest: 7,
    head,
    contract: plan.binding.contract,
  });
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
  const gLine = (digest: string, out: string) => [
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

test('known limit: a base whose checks need a launcher from node_modules plans nothing in P, so verify stays missing', async (t) => {
  const world = verifyWorld(t);
  const head = git(world, 'rev-parse', 'HEAD');
  const confirm = ['verify', 'confirm', ...world.shared(), '--head', head, ...APPROVE];
  assert.equal(await run(confirm, world.host), EXIT.passed);
  // The twin: a base without such checks plans (the confirmed base, the correspondence path).
  const { group } = groupCommit(world, head);
  const planned = join(world.root, 'plan-without-checks');
  assert.equal(await run(planLine(world, head, group, planned), world.host), EXIT.passed);
  assert.equal(world.line().outcome, 'planned');
  // The base moves on: its configuration asks for the type check, whose compiler launcher the
  // adapter finds only in node_modules. P installs nothing, so its read-only tree holds none.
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
    const tree = git(world, 'merge-tree', '--write-tree', moved, head).split('\n')[0]!;
    const movedGroup = git(
      world,
      '-c',
      'user.name=Toy Queue',
      '-c',
      'user.email=queue@example.invalid',
      'commit-tree',
      tree,
      '-p',
      moved,
      '-m',
      'Toy group on the moved base',
    );
    const out = join(world.root, name);
    const line = planLine(world, head, movedGroup, out);
    line[line.indexOf('--base') + 1] = moved;
    assert.equal(await run(line, world.host), EXIT.domainBlocked, JSON.stringify(world.line()));
    return { answer: world.line(), out };
  };
  const limited = await planOn(withChecks, 'plan-with-checks');
  assert.equal(limited.answer.outcome, 'unplanned');
  assert.equal(limited.answer.reason, LIMIT_REASON, JSON.stringify(limited.answer));
  // Nothing is written, so V does not run and G finds no plan: verify stays missing.
  assert.equal(existsSync(limited.out), false);
  // Its twin: the same base with the compiler's launcher in the tree itself gets past the adapter;
  // P then stops on the moved configuration, as any transfer does.
  const launcher = await planOn(
    {
      ...withChecks,
      'node_modules/typescript/package.json': JSON.stringify({
        name: 'typescript',
        version: '5.0.0',
        bin: { tsc: './bin/tsc' },
      }),
      'node_modules/typescript/bin/tsc': '#!/usr/bin/env node\n',
    },
    'plan-with-launcher',
  );
  assert.equal(launcher.answer.reason, 'configuration_changed', JSON.stringify(launcher.answer));
});
