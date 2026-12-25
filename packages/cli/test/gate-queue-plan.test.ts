// `temrax gate queue-plan`, job P of the queue run (stage 1b, row M7.6a): without a confirmation it
// plans nothing; with the architect's confirmation of the predicted merge it plans the group commit
// from a read-only work tree, on the confirmed base and tree, and writes P's artifact folder for V.
// History, release-version and compiler identity cases are in gate-queue-plan-history.test.ts,
// gate-queue-plan-version.test.ts and gate-queue-plan-compiler.test.ts. Invented values.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { before } from 'node:test';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';
import {
  cloneAt,
  commitOnto,
  compilerStandIn,
  groupCommit,
  groupCommitOn,
  planLine,
  planWithoutApproval,
} from './support/gate-queue-plan.ts';
import { queueWorld } from './support/queue-world.ts';
import { gitPath } from './support/world.ts';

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
