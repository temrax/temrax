import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import { fixtureObject, recordOf } from '../../telemetry/test/support.ts';
import type { Host } from '../src/host.ts';
import {
  baseline,
  originalFacts,
  projectWithRecords,
  rounds,
  sha,
  type Reading,
} from './support/observe-records.ts';
import { git } from './support/observed.ts';
import { mergedPull, store } from './support/timing-pull.ts';

test('a queue head places router costs exactly once after a squash on a newer base', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { project, options, subject } = collect;
  const tree = (commit: string) => git(project.repository, null, 'rev-parse', commit + '^{tree}');
  assert.notEqual(tree(subject.head), tree(collect.group));

  // Only the queue can connect this result to pull 11. No local decision was stored.
  const results = (name: string) => ['--router-results', join(project.runs, name)];
  const router = (reading: Reading) =>
    reading.events.filter((event) => event.source.adapter === 'router-result');
  const missing = await collect(results('approve'));
  assert.equal(missing.awaiting, 1);
  assert.deepEqual(router(missing), []);

  // An unrelated candidate must not inherit the same queue entry.
  const queue = options.slice(0, 4);
  const other = await collect([...queue, ...results('open')]);
  assert.equal(other.awaiting, 1);
  assert.deepEqual(router(other), []);

  let firstCost;
  for (let pass = 0; pass < 2; pass++) {
    const reading = await collect([...queue, ...results('approve')]);
    if (pass === 0) firstCost = reading.delivery.cost;
    else {
      assert.equal(reading.line.appended, 0);
      assert.deepEqual(reading.delivery.cost, firstCost);
    }
    assert.equal(reading.awaiting, 0);
    // These amounts and the delivery are literal facts of the toy result and Git history.
    const usage = router(reading).flatMap((event) =>
      event.kind === 'usage' ? [[event.context.delivery, event.payload.tokens.input]] : [],
    );
    const costs = router(reading).flatMap((event) =>
      event.kind === 'cost' && event.payload.basis === 'api_equivalent'
        ? [[event.context.delivery, event.payload.amountUsd]]
        : [],
    );
    assert.deepEqual(usage, [['TOY.1', 4000]]);
    assert.deepEqual(costs, [['TOY.1', 0.0123]]);
  }
});

test('a session binds through the queue record when main moved before the landing', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  // The landed tree is not the tree of the head, and no decision record is stored.
  const without = await collect([]);
  const withQueue = await collect(collect.options.slice(0, 4));
  assert.deepEqual([without.placed, withQueue.placed], [0, 2]);
  assert.ok(withQueue.delivery.cost.valued > without.delivery.cost.valued);
});

test('a session that held only a commit below the queue head stays without a delivery', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { world, project, subject, options } = collect;
  const identity = ['-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid'];
  const tree = `${subject.head}^{tree}`;
  const commit = [...identity, 'commit-tree', tree, '-p', subject.head, '-m', 'Later work'];
  const head = git(project.repository, null, ...commit);
  const read = (name: string) => JSON.parse(readFileSync(join(world.root, 'queue', name), 'utf8'));
  const [entry, gate] = [read('queue-run.json'), read('decision.json')];
  gate.subject.head = head;
  entry.head = head;
  for (const view of [entry.entry.first, entry.entry.last]) view.entry.head = head;
  const decision = parseGovernanceRecord(JSON.stringify(gate), 'gate-decision');
  entry.decision.digest = governanceRecordDigest(decision);
  world.file('queue/queue-run.json', JSON.stringify(entry));
  world.file('queue/decision.json', JSON.stringify(gate));
  const { placed, events } = await collect(options.slice(0, 4));
  assert.ok(events.some((event) => event.kind === 'gate_decision'));
  assert.equal(placed, 0);
});

test('a queue head does not place a work result on the same commit', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { world, subject, options } = collect;
  const work = fixtureObject('router-work-result-v2.json');
  work.binding.head = subject.head;
  world.file('results/result.json', JSON.stringify(work));
  const reading = await collect([
    ...options.slice(0, 4),
    '--router-results',
    join(world.root, 'results'),
  ]);
  assert.equal(reading.awaiting, 1);
});

test('a queue head with incompatible landing claims stays unassigned', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { world, project, options, group, subject } = collect;
  const args = [...options.slice(0, 4), '--router-results', join(project.runs, 'approve')];
  const run = (name: string) => JSON.parse(readFileSync(join(world.root, 'queue', name), 'utf8'));
  const entry = run('queue-run.json');
  const gate = run('decision.json');
  const pending = async () => {
    const reading = await collect(args);
    assert.equal(reading.awaiting, 1);
    assert.ok(!reading.events.some((event) => event.source.adapter === 'router-result'));
  };
  const moved = structuredClone(entry);
  moved.entry.last.entry.entry = 'different';
  world.file('queue/queue-run.json', JSON.stringify(moved));
  await pending();
  world.file('queue/queue-run.json', JSON.stringify(entry));

  git(project.repository, null, 'commit', '--allow-empty', '-m', 'TOY.2 Another landing (#12)');
  const second = git(project.repository, null, 'rev-parse', 'main');
  // The empty commit has the same tree as its parent. Neither tree is the reviewed tree.
  function addClaim(folder: string, head: string) {
    const pair = structuredClone(entry);
    const decision = structuredClone(gate);
    const change = { head, base: group, pullRequest: 12 };
    Object.assign(decision.subject, change);
    Object.assign(pair, change, { group: second });
    for (const read of [pair.entry.first, pair.entry.last])
      Object.assign(read.entry, { pull: 12, head });
    pair.decision.digest = governanceRecordDigest(
      parseGovernanceRecord(JSON.stringify(decision), 'gate-decision'),
    );
    mkdirSync(join(world.root, 'queue', folder));
    world.file('queue/' + folder + '/queue-run.json', JSON.stringify(pair));
    world.file('queue/' + folder + '/decision.json', JSON.stringify(decision));
  }
  addClaim('second', subject.head);
  await pending();
  // A disagreement about the second landing cannot erase its earlier claim on this head.
  addClaim('conflict', project.open);
  await pending();
});

test('a router approval keeps its identity and answer with and without its own store verdict', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, subject, options } = collect;
  const original = baseline(collect);
  const before = await collect(original);
  assert.equal(before.delivery.state, 'checked');
  assert.equal(originalFacts(before).measurements.length, 2);
  const routerOnly = await collect([...original, '--record-repository', subject.repository]);
  assert.deepEqual(originalFacts(routerOnly), originalFacts(before));
  assert.ok(!routerOnly.events.some((event) => event.source.adapter === 'review-verdict'));
  const digest = sha(readFileSync(join(project.runs, 'approve', 'result.json'), 'utf8'));
  rounds(collect, digest);
  // Even when only the store is read again, the router outcome is still in the journal.
  const linked = await collect(options.slice(0, 4));
  assert.ok(
    linked.events.some(
      (event) =>
        event.kind === 'review_outcome' &&
        event.source.adapter === 'review-verdict' &&
        event.payload.result === digest,
    ),
  );
  assert.deepEqual(originalFacts(linked), originalFacts(before));
  assert.equal(before.delivery.process.reviewRounds, null);
  assert.equal(linked.delivery.process.reviewRounds, 2);
  assert.ok(
    linked.delivery.process.roles?.some(
      (run) => run.role === collect.verdict.binding.assignment.role && run.client === 'router',
    ),
  );
  assert.equal((await collect([...original, ...options.slice(0, 4)])).line.appended, 0);
});

for (const mismatch of ['head', 'pull'] as const) {
  test('a verdict for a different ' + mismatch + ' cannot approve the delivery', async (t) => {
    const collect = projectWithRecords(t, 'required');
    const { project, verdict } = collect;
    if (mismatch === 'head') verdict.binding.head = project.open;
    else verdict.binding.pullRequest = 12;
    store(project.repository, 'verdicts', [JSON.stringify(verdict)]);
    const reading = await collect();
    assert.deepEqual(reading.single(), { checked: false, reasons: ['review_missing'] });
    assert.ok(
      !reading.events.some(
        (event) => event.kind === 'review_outcome' && event.payload.operation === 'review',
      ),
    );
    assert.ok(
      reading.events.some(
        (event) => event.kind === 'review_outcome' && event.payload.operation === 'qa',
      ),
    );
    assert.equal((await collect()).line.appended, 0);
  });

  test(
    'a request for changes on a different ' + mismatch + ' leaves a measured approval intact',
    async (t) => {
      const collect = projectWithRecords(t, 'required');
      const { project, verdict, options } = collect;
      const original = baseline(collect);
      const before = await collect(original);
      assert.equal(before.delivery.state, 'checked');
      verdict.verdictLine = 'VERDICT: REQUEST_CHANGES';
      if (mismatch === 'head') verdict.binding.head = project.open;
      else verdict.binding.pullRequest = 12;
      store(project.repository, 'verdicts', [JSON.stringify(verdict)]);
      const withStore = await collect([...original, ...options.slice(0, 4)]);
      assert.deepEqual(originalFacts(withStore), originalFacts(before));
      assert.ok(
        !withStore.events.some(
          (event) => event.kind === 'review_outcome' && event.source.adapter === 'review-verdict',
        ),
      );
    },
  );
}

test('a title alone cannot bind a store, a matching pull timeline can', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world, subject, project, group, result } = collect;
  world.file(
    'results/verify-result.json',
    JSON.stringify({ ...result, candidate: project.merged }),
  );
  const options = [
    '--record-repository',
    subject.repository,
    '--verify-results',
    join(world.root, 'results'),
  ];
  const first = await collect(options);
  assert.equal(first.delivery.state, 'not_checked');
  // The verdict and the decision wait. A QA record needs no head, and it approves nothing.
  assert.equal(first.line.recordsAwaitingBinding, 2);
  assert.deepEqual(
    first.events.flatMap((event) =>
      event.kind === 'review_outcome' || event.kind === 'gate_decision'
        ? [event.source.adapter]
        : [],
    ),
    ['role-result'],
  );
  const answers = JSON.parse(
    readFileSync(
      new URL('../../ci-github-actions/test/fixtures/pull-facts.json', import.meta.url),
      'utf8',
    ),
  );
  const repo = answers.timeline.data.repository;
  repo.nameWithOwner = subject.repository;
  repo.pullRequest.headRefOid = subject.head;
  repo.pullRequest.mergeCommit.oid = group;
  const host: Host = {
    ...world.host,
    github: () => ({
      async run(args) {
        const response =
          args[1] === 'graphql'
            ? args.some((arg) => arg.includes('baseRefName'))
              ? mergedPull(subject.head, subject.base)
              : answers.timeline
            : args.at(-1)!.includes('event=pull_request')
              ? answers.ci
              : answers.group;
        return { exit: 0, stdout: recordOf(response).bytes };
      },
    }),
  };
  const linked = await collect([...options, '--github-repository', subject.repository], host);
  assert.equal(linked.delivery.state, 'checked');
  assert.equal(linked.line.recordsAwaitingBinding, 0);
  assert.ok(
    linked.events.some(
      (event) => event.kind === 'gate_decision' && event.payload.origin === 'local',
    ),
  );
});

test('a queue pair and store records await landing, then enter the journal once', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, world, options, subject } = collect;
  // The option names the repository of the records. The origin would give another name.
  const origin = 'https://github.com/toy-org/another-repo.git';
  git(project.repository, null, 'remote', 'add', 'origin', origin);
  git(project.repository, null, 'branch', 'before-landing', subject.base);
  const pending = await collect(options, world.host, 'refs/heads/before-landing');
  assert.equal(pending.line.recordsAwaitingBinding, 4);
  const adapters = new Set(['review-verdict', 'role-result', 'gate-local', 'gate-queue']);
  assert.ok(!pending.events.some((event) => adapters.has(event.source.adapter)));
  const landed = await collect();
  assert.equal(landed.delivery.state, 'checked');
  assert.equal(landed.line.recordsAwaitingBinding, 0);
  for (const adapter of adapters) {
    const records = landed.events.filter((event) => event.source.adapter === adapter);
    assert.equal(records.length, 1, adapter);
    assert.notEqual(records[0]!.kind, 'gap');
  }
  assert.equal((await collect()).line.appended, 0);
});

test('a refusal added earlier in the walk cannot renumber an unreadable queue entry', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world } = collect;
  const root = join(world.root, 'queue');
  symlinkSync(join(world.root, 'results'), join(root, 'z-unreadable'), 'junction');
  const first = await collect();
  const gaps = (reading: Reading) =>
    reading.events.filter((event) => event.source.adapter === 'gate-queue' && event.kind === 'gap');
  assert.equal(gaps(first).length, 1);
  mkdirSync(join(root, 'a-missing'));
  world.file('queue/a-missing/queue-run.json', '{}');
  const next = await collect();
  assert.equal(next.line.appended, 1);
  assert.equal(gaps(next).length, 2);
  assert.equal((await collect()).line.appended, 0);
});

test('a local green pointer selects only its two records in a mixed evidence store', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world, subject, green, result } = collect;
  const options = baseline(collect);
  const before = await collect(options);
  assert.equal(before.delivery.state, 'checked');
  green.binding.head = subject.head;
  const proof = JSON.stringify(green);
  const folder = join(world.root, 'journal', 'a'.repeat(32), green.run);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'green'), JSON.stringify({ green: sha(proof) }) + '\n');
  world.file('evidence/' + sha(proof), proof);
  const bound = [...options, '--verify-evidence', world.root];
  const first = await collect(bound);
  assert.deepEqual(originalFacts(first), originalFacts(before));
  assert.equal(first.events.filter((event) => event.kind === 'verification_step').length, 1);
  assert.equal(
    first.events.find((event) => event.kind === 'verification_outcome')!.payload.run,
    sha('verify-run\n' + result.run),
  );
  for (const blob of [
    'report bytes\0',
    JSON.stringify({ kind: 'execution', run: green.run }),
    'x'.repeat(8 * 1024 * 1024 + 1),
  ])
    world.file('evidence/' + sha(blob), blob);
  const mixed = await collect([...bound, '--record-repository', subject.repository]);
  assert.deepEqual(originalFacts(mixed), originalFacts(first));
  assert.deepEqual(
    mixed.events.filter((event) => event.source.adapter === 'verify-step'),
    first.events.filter((event) => event.source.adapter === 'verify-step'),
  );
  assert.deepEqual(
    mixed.sources.find((source) => source.adapter === 'verify-step'),
    { adapter: 'verify-step', read: 2, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  );
  assert.ok(
    !mixed.events.some((event) => event.kind === 'gap' && event.source.adapter === 'verify-step'),
  );
  assert.equal((await collect(bound)).line.appended, 0);
});
