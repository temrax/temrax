import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import {
  defaultPredicate,
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import { fixtureObject } from '../../../telemetry/test/support.ts';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { EXIT } from '../../src/outcome.ts';
import { git, MAIN, observed, PATTERN } from './observed.ts';
import { store } from './timing-pull.ts';
import { makeWorld } from './world.ts';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function projectWithRecords(
  t: TestContext,
  mode: 'required' | 'observing',
  change?: 'missing' | 'moved' | 'conflict' | 'damaged' | 'other-tree' | 'unknown' | 'advanced',
) {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 }, {}, change === 'advanced');
  for (const folder of ['queue', 'results']) mkdirSync(join(world.root, folder));
  const { repository, merged: head } = project;
  const rev = (name: string) => git(repository, null, 'rev-parse', name);
  const group = rev('main');
  const base = rev('main^');
  const tree = rev('main^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: 11, base, head };
  const green = fixtureObject('green-record-v1.json');
  Object.assign(green.binding, { head: group, base, tree });
  green.mode = mode;
  const proof = JSON.stringify(green);
  const verdict = fixtureObject('verdict-v1.json');
  Object.assign(verdict.binding, subject);
  const role = fixtureObject('role-result-v1.json');
  Object.assign(role.binding, subject);
  const reviews = [JSON.stringify(verdict)];
  if (change === 'unknown') reviews.push(JSON.stringify({ ...verdict, schemaVersion: 29 }));
  if (change === 'conflict')
    reviews.push(JSON.stringify({ ...verdict, verdictLine: 'VERDICT: REQUEST_CHANGES' }));
  store(repository, 'verdicts', reviews);
  store(repository, 'results', [JSON.stringify(role)]);
  const gate = fixtureObject('decision-212.json');
  gate.subject = { ...subject, tree };
  Object.assign(gate, { decision: 'merge', effectLevel: 'required', disclosures: [], reasons: [] });
  gate.inputs.verify = sha(proof);
  const decision = parseGovernanceRecord(JSON.stringify(gate), 'gate-decision');
  if (change !== 'advanced') store(repository, 'decisions', [canonicalGovernanceText(decision)]);
  const queue = fixtureObject('queue-run-212.json');
  Object.assign(queue, subject, { group, tree: { group: tree, merge: tree } });
  queue.records.recorded.repository = subject.repository;
  Object.assign(queue, { exit: 0, outcome: 'passed' });
  queue.decision = {
    decision: gate.decision,
    effectLevel: gate.effectLevel,
    reasons: [],
    disclosures: [],
    required: gate.required,
    digest: governanceRecordDigest(decision),
  };
  for (const read of [queue.entry.first, queue.entry.last])
    Object.assign(read.entry, { pull: 11, head });
  if (change === 'moved') queue.entry.last.entry.entry = 'other';
  world.file('queue/queue-run.json', JSON.stringify(queue));
  world.file('queue/decision.json', JSON.stringify(gate));

  const result = fixtureObject('verify-result-v1.json');
  Object.assign(result, {
    mode,
    run: sha(green.run),
    candidate: group,
    base,
    tree,
    gateValid: mode === 'required' ? true : null,
    counts: { obligations: 1, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 0, cases: 12 },
  });
  result.plan.basePlan = green.binding.basePlan;
  if (change === 'other-tree') result.tree = 'e'.repeat(40);
  world.file('results/verify-result.json', JSON.stringify(result));
  mkdirSync(join(world.root, 'evidence', sha(proof).slice(0, 2)), { recursive: true });
  world.file('evidence/' + sha(proof).slice(0, 2) + '/' + sha(proof), proof);
  const step = JSON.stringify(fixtureObject('step-record-v1.json'));
  if (change !== 'missing') world.file('evidence/' + sha(step), change === 'damaged' ? '{' : step);

  const args = [
    'observe',
    '--repository',
    repository,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
    '--record-repository',
    subject.repository,
    '--queue-runs',
    join(world.root, 'queue'),
    '--verify-results',
    join(world.root, 'results'),
    '--verify-evidence',
    join(world.root, 'evidence'),
  ];
  const collect = async (
    options: readonly string[] = args.slice(7),
    host: Host = world.host,
    main = MAIN,
  ) => {
    const baseArgs = args.slice(0, 7);
    baseArgs[4] = main;
    assert.equal(await run([...baseArgs, '--root', project.store, ...options], host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(project.store, line.reportJson), 'utf8'),
    );
    const journal = await readJournal(
      fileDestination(streamLayout(project.store, { namespace: 'observation' }, 'operational')),
    );
    assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
    const events = journal.entries.map((item) => item.event);
    return {
      line,
      delivery: report.deliveries[0]!,
      events,
      /** What the single records show, without the queue's decision about Q. */
      single() {
        const { delivery } = report.deliveries[0]!;
        const committed = new Date(git(repository, null, 'log', '-1', '--format=%cI', group));
        const landed = { delivery, commit: group, tree, pullRequest: 11 };
        const merges = [{ ...landed, mergedAt: committed.toISOString() }];
        return defaultPredicate.judge({ delivery, merges }, events);
      },
      sources: report.run!.sources,
      placed: report.run!.sessions.placed,
      awaiting: report.run!.routerResultsAwaitingBinding,
      group,
      head,
    };
  };
  return Object.assign(collect, {
    world,
    project,
    subject,
    group,
    green,
    result,
    verdict,
    options: args.slice(7),
  });
}

export type Project = ReturnType<typeof projectWithRecords>;
export type Reading = Awaited<ReturnType<Project>>;

export function rounds(collect: Project, result?: string) {
  const { project, verdict } = collect;
  const earlier = structuredClone(verdict);
  earlier.binding.assignment.round = 1;
  earlier.job.result = '9'.repeat(64);
  earlier.verdictLine = 'VERDICT: REQUEST_CHANGES';
  if (result) verdict.job.result = result;
  store(project.repository, 'verdicts', [JSON.stringify(verdict), JSON.stringify(earlier)]);
}

export function baseline(collect: Project) {
  const { world, project, subject, result } = collect;
  // A result on H already binds through Git without the new sources.
  world.file('results/verify-result.json', JSON.stringify({ ...result, candidate: subject.head }));
  return [
    '--verify-results',
    join(world.root, 'results'),
    '--router-results',
    join(project.runs, 'approve'),
  ];
}

export function originalFacts({ delivery, events }: Reading) {
  return {
    state: delivery.state,
    reasons: delivery.reasons,
    measurements: events.filter(
      (event) =>
        event.kind === 'verification_outcome' ||
        (event.kind === 'review_outcome' && event.source.adapter === 'router-result'),
    ),
  };
}
