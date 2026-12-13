import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  readPrivateJournalEntry,
  readTeamReport,
  readTeamEntry,
} from '@temrax/schema/observer-event';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PROMPT_CANARY, SESSION_CANARY } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

test('observe binds the local account, shares only measurements and leaves single-user observation alone', async (t) => {
  const world = makeWorld(t);
  const observation = {
    predicate: 'merged-router-approval',
    destination: 'git-ref',
    freeText: true,
  };
  const { repository, runs } = observed(world, {
    schemaVersion: 7,
    operation: { mode: 'team' },
    observation,
    delivery: {
      stages: [
        {
          component: 'queue-gate',
          stage: 'required',
          date: '2026-01-01',
          evidence: 'check',
          decision: 'decision',
        },
      ],
    },
    mergeGovernance: { approvers: ['toy-owner'] },
  });
  const args = ['observe', '--repository', repository, '--main', MAIN, '--router-results', runs];
  const output = () => JSON.parse(world.lines.at(-1)!);
  const report = () =>
    readTeamReport(readFileSync(join(repository, output().teamReportJson), 'utf8'));
  const prefix = 'refs/temrax/observation/operational/';
  git(repository, null, 'config', 'temrax.account', 'First');
  assert.equal(await run(args, world.host), EXIT.passed, world.lines.at(-1));
  const companion = report();
  assert.equal(companion.people.length, 1);
  assert.equal(companion.people[0]!.account, 'First');
  assert.equal(companion.team.deliveries, 1);
  const local = JSON.parse(readFileSync(join(repository, output().reportJson), 'utf8'));
  assert.deepEqual(companion.team.perDelivery, local.figures.costPerCheckedDelivery.perDelivery);
  assert.ok(companion.team.total?.maxUsd);
  const journal = (ref: string) => git(repository, null, 'show', prefix + ref + ':entries.jsonl');
  const privateLines = journal('private/person-first/journal');
  const versions = new Set<number>();
  for (const line of privateLines.split('\n')) {
    const entry = readPrivateJournalEntry(line);
    assert.equal(entry.event.context.account, 'First');
    versions.add(entry.schemaVersion);
  }
  assert.deepEqual(versions, new Set([4, 6]));
  const team = journal('team/person-first');
  for (const line of team.split('\n'))
    assert.equal(readTeamEntry(line).event.context.account, 'First');
  for (const canary of [
    'session_place',
    'delivery_activity',
    PROMPT_CANARY,
    SESSION_CANARY,
    repository,
    'TOY.1',
    '"model"',
    '"source":{',
  ])
    assert.ok(!team.includes(canary));
  const tip = git(repository, null, 'rev-parse', prefix + 'team/person-first');
  git(repository, null, 'config', '--unset', 'temrax.account');
  assert.equal(await run(args, world.host), EXIT.domainBlocked);
  assert.equal(
    report().gaps.some((item) => item.dimension === 'attribution'),
    true,
  );
  assert.equal(report().people.length, 1);
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 2, observation }),
  );
  assert.equal(await run(args, world.host), EXIT.passed);
  assert.equal(output().teamReportJson, undefined);
  assert.ok(journal('journal').includes('"model"'));
  assert.equal(git(repository, null, 'rev-parse', prefix + 'team/person-first'), tip);
});
