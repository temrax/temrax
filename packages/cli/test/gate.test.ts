// `temrax gate` end to end without a green record, on the local VCS adapter: the real composition
// judges, writes the decision and publishes its report, and nothing merges (REQ-GATE-001, -006,
// -009); an observing gate records and never merges; no option skips a check (REQ-GATE-007); the
// first two recovery cases of record 0016 decision 8; the checkout and the command line are read
// exactly. No helper starts: without a green record and without review records the gate runs no
// stack adapter and builds no view. The green cases are in gate-green.test.ts and
// gate-green-unmerged.test.ts.
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import { sha256 } from '@temrax/verify';
import { GATE_ACCEPT_OPTIONS, GATE_OPTIONS } from '../src/gate.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { ABSENT_GREEN, gateWorld, git } from './support/gate-world.ts';

const DECISIONS = 'refs/temrax/decisions';

test('a required gate without a green record blocks, records and reports, and merges nothing', async (t) => {
  const world = await gateWorld(t);
  assert.equal(await world.run(world.gateArgs()), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'blocked');
  assert.equal(line.decision.decision, 'block');
  assert.equal(line.decision.effectLevel, 'required');
  assert.ok(line.decision.reasons.some((reason: any) => reason.code === 'verify_missing'));
  assert.deepEqual(line.contract, { package: 'demo', digest: world.contract });
  assert.equal(line.tree, git(world.bare, ['rev-parse', `${world.head}^{tree}`]));
  assert.equal(line.judgements, 1);
  assert.deepEqual(line.report, { status: 'reported' });
  assert.equal(line.merge, null);
  assert.equal(world.main(), world.base);
  // The decision is in its store under the digest the line names.
  const listing = git(world.bare, ['ls-tree', '--name-only', DECISIONS]);
  assert.ok(listing.split('\n').includes(line.decision.digest));
  // The report on the pull request is the decision's.
  const report = git(world.bare, [
    'cat-file',
    'blob',
    `refs/temrax/reports/7:${line.decision.digest}.md`,
  ]);
  assert.match(report, /^# Gate decision: block$/mu);
});

test('the same run again repeats the decision and the report', async (t) => {
  const world = await gateWorld(t);
  await world.run(world.gateArgs());
  const first = world.last();
  await world.run(world.gateArgs());
  const second = world.last();
  assert.equal(second.decision.digest, first.decision.digest);
  assert.equal(second.decision.repeated, true);
  assert.deepEqual(second.report, { status: 'repeated' });
});

test('an observing gate would block, discloses it, exits 0 and merges nothing', async (t) => {
  const world = await gateWorld(t, { config: { gateEffect: 'observing' } });
  assert.equal(await world.run(world.gateArgs()), EXIT.passed);
  const line = world.last();
  assert.equal(line.outcome, 'observed');
  assert.equal(line.decision.decision, 'would-block');
  assert.ok(line.decision.disclosures.includes('observing-no-merge-guarantee'));
  assert.equal(line.merge, null);
  assert.equal(world.main(), world.base);
  assert.equal((await world.vcs.read(7)).state, 'ready');
});

test('a head that does not descend from the base is refused before any judgement', async (t) => {
  const world = await gateWorld(t);
  // Another pull request whose head forks below its base: nothing can land fast-forward.
  const side = world.commitOn(world.base, { 'src/a.ts': 'export const a = 3;\n' }, 'Side');
  const later = world.commitOn(world.base, { 'src/b.ts': 'export const b = 1;\n' }, 'Later');
  await world.vcs.openDraft({ id: 8, base: later, head: side });
  await world.vcs.ready(8);
  git(world.checkout, ['checkout', '--quiet', '--detach', side]);
  const args = world.gateArgs();
  args[args.indexOf('7')] = '8';
  assert.equal(await world.run(args), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'merge_refused');
  assert.deepEqual(line.merge, { refused: 'non_fast_forward' });
  assert.equal(line.decision, null);
  assert.equal(line.judgements, 0);
  assert.equal(world.tip(DECISIONS), null);
});

test('the checkout must be a clean worktree of the repository at the head', async (t) => {
  const world = await gateWorld(t);
  const refusedWith = async (args: readonly string[]) => {
    assert.equal(await world.run(args), EXIT.refused);
    assert.equal(world.last().refusal, 'checkout_unusable');
    assert.equal(world.tip(DECISIONS), null);
  };
  // A file the head does not have.
  writeFileSync(join(world.checkout, 'stray.txt'), 'not committed\n');
  await refusedWith(world.gateArgs());
  rmSync(join(world.checkout, 'stray.txt'));
  // Another commit than the head.
  git(world.checkout, ['checkout', '--quiet', '--detach', world.base]);
  await refusedWith(world.gateArgs());
  git(world.checkout, ['checkout', '--quiet', '--detach', world.head]);
  // The working repository holds the same commits but is another repository.
  const args = world.gateArgs();
  args[args.indexOf(world.checkout)] = world.work;
  git(world.work, ['checkout', '--quiet', '--detach', world.head]);
  await refusedWith(args);
  // Twin: the clean worktree at the head is judged.
  assert.equal(await world.run(world.gateArgs()), EXIT.domainBlocked);
  assert.equal(world.last().outcome, 'blocked');
});

test('no option of either command skips a check: there is no force switch', async (t) => {
  // Adapter choices cannot supply evidence for a check.
  assert.deepEqual(Object.keys(GATE_OPTIONS).sort(), [
    '--authors',
    '--checkout',
    '--ci',
    '--contract',
    '--gh',
    '--git',
    '--green',
    '--pull-request',
    '--repository',
    '--repository-name',
    '--vcs',
  ]);
  assert.deepEqual(Object.keys(GATE_ACCEPT_OPTIONS).sort(), [
    '--ci',
    '--contract',
    '--gh',
    '--git',
    '--github-app-id',
    '--github-app-key',
    '--pull-request',
    '--repository',
    '--repository-name',
    '--surface',
    '--vcs',
  ]);
  const world = await gateWorld(t);
  for (const extra of [
    ['--force'],
    ['--yes'],
    ['--skip-verify'],
    ['--no-verify'],
    ['--admin'],
    ['--effect-level', 'observing'],
    ['--override', '{}'],
    ['--bypass'],
  ]) {
    assert.equal(await world.run(world.gateArgs(extra)), EXIT.refused);
    assert.equal(world.last().refusal, 'invalid_option');
  }
  assert.equal(world.tip(DECISIONS), null);
  assert.equal(world.main(), world.base);
});

test('the command line is read exactly before anything is read from Git', async (t) => {
  const world = await gateWorld(t);
  const replace = (option: string, value: string) => {
    const args = world.gateArgs();
    args[args.indexOf(option) + 1] = value;
    return args;
  };
  for (const [args, refusal] of [
    [replace('--green', 'not-a-digest'), 'invalid_option'],
    [replace('--pull-request', '0'), 'invalid_option'],
    [replace('--repository-name', 'no spaces allowed'), 'invalid_option'],
    [replace('--checkout', 'relative/checkout'), 'invalid_option'],
    [replace('--contract', join(world.world.root, 'missing.json')), 'contract_unreadable'],
    [replace('--pull-request', '99'), 'vcs_refused'],
  ] as const) {
    assert.equal(await world.run(args), EXIT.refused);
    assert.equal(world.last().refusal, refusal);
  }
  assert.equal(world.tip(DECISIONS), null);
});

test('recovery case 1: the gate throws on a damaged evidence entry; it runs again once it is gone', async (t) => {
  const world = await gateWorld(t);
  // An entry under the green digest whose bytes are not that digest's: the evidence store's own
  // refusal reaches the composition as an unexpected error.
  const evidence = join(placesOf(world.host.home).state, 'verify', 'evidence');
  const folder = join(evidence, ABSENT_GREEN.slice(0, 2));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, ABSENT_GREEN), 'damaged bytes\n');
  assert.notEqual(sha256('damaged bytes\n'), ABSENT_GREEN);
  assert.equal(await world.run(world.gateArgs()), EXIT.failed);
  const line = world.last();
  assert.deepEqual(Object.keys(line).sort(), ['command', 'exit', 'failure']);
  assert.equal(line.command, 'gate');
  // Nothing merged, nothing decided, nothing reported.
  assert.equal(world.main(), world.base);
  assert.equal(world.tip(DECISIONS), null);
  assert.equal(world.tip('refs/temrax/reports/7'), null);
  // The way back: remove the cause and run again; no option was needed.
  rmSync(join(folder, ABSENT_GREEN));
  assert.equal(await world.run(world.gateArgs()), EXIT.domainBlocked);
  assert.equal(world.last().outcome, 'blocked');
  assert.notEqual(world.tip(DECISIONS), null);
});

test('recovery case 2: a gate that blocks every delivery merges nothing; the lowered level records', async (t) => {
  // A required role without profiles or family policy: no review of it can ever be written, so
  // every delivery of this base blocks.
  const config = { required: [{ role: 'ghost', paths: 'repository' as const }] };
  const world = await gateWorld(t, { config });
  assert.equal(await world.run(world.gateArgs()), EXIT.domainBlocked);
  const blocked = world.last();
  assert.equal(blocked.decision.decision, 'block');
  assert.ok(
    blocked.decision.reasons.some(
      (reason: any) => reason.code === 'assignment_missing' && reason.role === 'ghost',
    ),
  );
  assert.equal(world.main(), world.base);
  // The way back is one rule change on the base: the gate's effect level lowered to `observing`.
  // It lands outside the gate, on the owner's word; then the same delivery is recorded and the gate
  // never merges.
  const lowered = await gateWorld(t, { config: { ...config, gateEffect: 'observing' } });
  assert.equal(await lowered.run(lowered.gateArgs()), EXIT.passed);
  const observed = lowered.last();
  assert.equal(observed.decision.decision, 'would-block');
  assert.ok(observed.decision.disclosures.includes('observing-no-merge-guarantee'));
  assert.equal(lowered.main(), lowered.base);
});

test('the decision record names the subject, the contract and the reasons the line shows', async (t) => {
  const world = await gateWorld(t);
  await world.run(world.gateArgs());
  const line = world.last();
  const text = git(world.bare, ['cat-file', 'blob', `${DECISIONS}:${line.decision.digest}`]);
  const record = parseGovernanceRecord(text, 'gate-decision');
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.subject.head, world.head);
  assert.equal(record.subject.base, world.base);
  assert.equal(record.inputs.contract, world.contract);
  assert.deepEqual(record.reasons, line.decision.reasons);
  assert.deepEqual(record.required, line.decision.required);
});
