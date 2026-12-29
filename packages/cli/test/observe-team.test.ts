import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import {
  readPrivateJournalEntry,
  readTeamReport,
  readTeamEntry,
} from '@temrax/schema/observer-event';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { INBOX_NAME, STREAM } from './support/claim-7.ts';
import {
  git,
  MAIN,
  observed,
  verificationFact,
  PROMPT_CANARY,
  SESSION_CANARY,
} from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { storeFast } from './support/observe-outcome.ts';
import { makeWorld } from './support/world.ts';

test('observe binds the local account, shares only measurements and leaves single-user observation alone', async (t) => {
  const world = makeWorld(t);
  const observation = {
    predicate: 'merged-router-approval',
    destination: 'git-ref',
    freeText: true,
  };
  const { repository, runs, store, worktree } = observed(world, {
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
  // A local proof store from another mode must not start the new rule for the team.
  storeFast(repository, 'proofs', ['{'], '2025-01-01T00:00:00Z');
  const args = [
    'observe',
    '--repository',
    repository,
    '--main',
    MAIN,
    '--root',
    store,
    '--router-results',
    runs,
  ];
  const output = () => JSON.parse(world.lines.at(-1)!);
  const report = () => readTeamReport(readFileSync(output().teamReportJson, 'utf8'));
  const prefix = 'refs/temrax/observation/operational/';
  git(repository, null, 'config', 'temrax.account', 'First');
  assert.equal(await run(args, world.host), EXIT.passed, world.lines.at(-1));
  const nested = join(worktree, 'ignored');
  const fact = verificationFact();
  const seed = (root: string) => {
    const inbox = join(root, ...STREAM, 'private', 'person-first', 'inbox');
    mkdirSync(inbox, { recursive: true });
    const file = join(inbox, INBOX_NAME(1));
    writeFileSync(file, JSON.stringify(fact) + '\n');
    return file;
  };
  const file = seed(nested);
  const snapshot = () => [
    world.listing(repository),
    world.listing(worktree),
    git(repository, null, 'for-each-ref', 'refs/temrax/'),
  ];
  const before = snapshot();
  assert.equal(
    await run(
      args.map((arg) => (arg === store ? nested : arg)),
      world.host,
    ),
    EXIT.refused,
  );
  assert.equal(output().refusal, 'root_inside_checkout');
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), fact);
  assert.equal(await run(args, world.host), EXIT.passed);
  for (const field of ['report', 'reportJson', 'teamReport', 'teamReportJson'] as const) {
    assert.ok(isAbsolute(output()[field]), `${field}: ${output()[field]}`);
    assert.ok(existsSync(output()[field]), `${field}: ${output()[field]}`);
    const content = readFileSync(output()[field], 'utf8');
    if (field.endsWith('Json')) assert.equal(typeof JSON.parse(content), 'object');
    else assert.match(content, /^# /u);
  }
  const companion = report();
  assert.equal(companion.people.length, 1);
  assert.equal(companion.people[0]!.account, 'First');
  assert.equal(companion.team.deliveries, 1);
  assert.deepEqual(output().proofs, { verified: 0, open: 0, earlier: 1 });
  assert.doesNotMatch(
    readFileSync(output().teamReportJson, 'utf8'),
    /proofs|proof open|earlier rule/u,
  );
  const local = JSON.parse(readFileSync(output().reportJson, 'utf8'));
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
  seed(store);
  assert.equal(await run(args, world.host), EXIT.passed);
  assert.ok(journal('private/person-first/journal').includes(fact.eventId));
  const tip = git(repository, null, 'rev-parse', prefix + 'team/person-first');
  git(repository, null, 'config', '--unset', 'temrax.account');
  assert.equal(await run(args, world.host), EXIT.domainBlocked);
  assert.equal(
    report().gaps.some((item) => item.dimension === 'attribution'),
    true,
  );
  assert.equal(report().people.length, 1);
  // Nobody can say whose journal it is, so the page shows no figure and says why.
  const sources = ['--repository', repository, '--main', MAIN, '--root', store];
  assert.equal(await run(['ui', '--no-open', ...sources], world.host), EXIT.passed);
  assert.deepEqual([output().journal, output().code], ['unreadable', 'account_unknown']);
  const { cost, journal: shown } = dataOf(readFileSync(output().page, 'utf8'));
  assert.equal(cost, null);
  assert.match(shown.message!, /git config temrax\.account/u);
  writeFileSync(
    join(repository, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 2, observation }),
  );
  assert.equal(await run([...args, '--config-dir', repository], world.host), EXIT.passed);
  assert.equal(output().teamReportJson, undefined);
  assert.ok(journal('journal').includes('"model"'));
  assert.equal(git(repository, null, 'rev-parse', prefix + 'team/person-first'), tip);
});
