// REQ-GATE-017. Verify the head with the scripted stack and slots. The CLI must
// recheck its real green record on a clean checkout of the two-parent commit.
import assert from 'node:assert/strict';
import { cpSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLocalVcs } from '@temrax/vcs-local';
import { canonicalText, checkGreenRecord, contractStoreMessage, executePlan } from '@temrax/verify';
import { contractHead, projectText } from '../../gate/test/support/world.ts';
import { executionWorld } from '../../verify/test/support/execution.ts';
import { passing } from '../../verify/test/support/verification.ts';
import { toyGroups } from '../../verify/test/support/world.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { APPROVER, git, NAME, plantRecords, PULL, teamGateConfig } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';

test('a team gate without a queue publishes the merge commit of the verified tree', async (t) => {
  const { root, host, lines } = makeHost(t);
  const bare = join(root, 'bare');
  const vcs = await createLocalVcs(bare);
  git(bare, ['config', '--local', 'temrax.account', APPROVER]);
  const account = await vcs.currentAccount();
  const configuration = projectText(teamGateConfig);
  const contract = { ...contractHead({ risks: [], surfaces: [] }), criteria: [] };
  const fixture = await executionWorld(t, {
    configuration: JSON.parse(configuration),
    contract,
    approval: (record) => ({
      ...record,
      schemaVersion: 3,
      mode: 'team',
      subject: null,
      approver: { role: 'architect', profile: 'toy-architect', account },
      growth: { initial: record.scaffold, previous: null, decision: 'within', approver: null },
    }),
    verify: { effectLevel: 'required' },
    groups: toyGroups().filter((group) => group.group === 'toy-alpha'),
  });
  const { base, head, toy, store } = fixture.world;
  // Use the fixture's already admitted plan and its real execution receipt.
  const execution = await executePlan(fixture.input(passing()));
  assert.equal(execution.outcome, 'executed');
  assert.equal(execution.verdict, 'passed');
  const { binding, approval, scaffold } = fixture.admission;
  const [step] = execution.obligations;
  assert.equal(step?.outcome, 'passed');
  const record = step.attempts.at(-1)?.record;
  assert.ok(record);
  const save = (approval: string) =>
    fixture.store.put(
      Buffer.from(
        canonicalText({
          schemaVersion: 1,
          kind: 'green-record',
          binding,
          scaffold,
          approval,
          run: execution.run,
          mode: 'required',
          steps: [{ step: step.step, record }],
          finishedAt: '2026-12-04T10:01:00.000Z',
        }),
      ),
    );

  const sources = { store, evidence: fixture.store, journal: fixture.journalRoot };
  const relabeled = await checkGreenRecord(sources, await save(scaffold));
  assert.equal(relabeled.outcome === 'invalid' && relabeled.reason, 'unbound_record');
  const green = await save(approval);
  git(toy.repository, [
    'push',
    bare,
    `${base}:refs/heads/main`,
    `${head}:refs/heads/topic`,
    store.ref,
  ]);
  const ready = JSON.stringify({ version: 1, id: PULL, base, head, state: 'ready' });
  const blob = git(bare, ['hash-object', '-w', '--stdin'], ready);
  git(bare, [
    'update-ref',
    `refs/temrax/pulls/${PULL}`,
    git(bare, ['mktree'], `100644 blob ${blob}\tpr.json\n`),
  ]);
  const file = join(root, 'contract.json');
  writeFileSync(file, canonicalText(contract));
  plantRecords(bare, 'refs/temrax/contracts', [canonicalText(contract)], contractStoreMessage);
  const places = verifyPlaces(placesOf(host.home).state);
  const journal = await journalFolder({ repository: bare, git: gitPath() }, store.ref, places);
  cpSync(fixture.storeFolder, places.evidence, { recursive: true });
  cpSync(fixture.journalRoot, journal, { recursive: true });

  const args = [
    'gate',
    '--repository',
    bare,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--green',
    green,
    '--contract',
    file,
    '--git',
    gitPath(),
  ];
  const exit = await run(args, host);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  const line = JSON.parse(lines.at(-1)!);
  assert.equal(line.outcome, 'merged');
  assert.equal(line.decision.effectLevel, 'required');
  assert.equal(line.decision.decision, 'merge');
  const tree = git(bare, ['rev-parse', head + '^{tree}']);
  assert.equal(line.tree, tree);
  assert.equal(git(bare, ['show', '-s', '--format=%P %T', 'main']), `${base} ${head} ${tree}`);
  assert.equal(git(bare, ['for-each-ref', 'refs/temrax/merge-locks']), '');
});
