// Independent observations for the team aggregate design. The store below accepts
// exactly one writer per revision and records what execution actually saw.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import type { MarkerStore } from '@temrax/core/evidence';
import type { AggregateJob } from '@temrax/core/vcs';
import type { GreenRecord, TeamMarker } from '@temrax/schema/verify';
import team from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import {
  aggregateHistory,
  basePlan,
  changedPaths,
  recordDigest,
  runTeamAggregate,
  type GitRepository,
  type Publication,
} from '../src/index.ts';
import { testStep, toyRepository } from './support/world.ts';

const assignmentPath = '.github/temrax/aggregate-assignment.json';
const start = 'a'.repeat(40);
const candidate = 'c'.repeat(40);
const repository = 'example/project';
const target = 'refs/heads/main';
const now = '2026-06-02T00:00:00Z';
const time = () => new Date(now);
const digest = 'd'.repeat(64);
const job = { repository, target, candidate, job: '17', attempt: 1 };
const publication: Publication = {
  digest,
  commit: 'b'.repeat(40),
  parent: start,
  assignment: {
    schemaVersion: 1,
    kind: 'aggregate-assignment',
    repository,
    target,
    approver: { account: 'toy-owner' },
    initialBase: start,
    scope: ['src/', 'test/'],
    validFrom: now,
    validUntil: '2026-06-03T00:00:00Z',
  },
};
const config = (approvers = ['TOY-owner']) =>
  resolveConfig({
    project: JSON.stringify({
      schemaVersion: 5,
      ...team,
      mergeGovernance: { approvers },
      evidence: { collection: { recommendAfter: 2 } },
    }),
  });

function scenario(git?: GitRepository) {
  const events: string[] = [];
  let text: string | null = null;
  let clock = time();
  const markers: MarkerStore = {
    kind: 'memory',
    async read() {
      return text;
    },
    async compareAndSet(expected, next) {
      if (text !== expected) return false;
      text = next;
      if (state.expireAtLock) clock = new Date(publication.assignment.validUntil);
      const marker: TeamMarker = JSON.parse(next);
      events.push(
        marker.running ? 'lock' : marker.lastGreen === state.job?.candidate ? 'advance' : 'retain',
      );
      return true;
    },
  };
  const state = {
    job: job as AggregateJob | null,
    policy: config(),
    publication: publication as Publication | null,
    publisher: 'toy-owner' as string | null,
    commits: [publication.commit, candidate] as string[] | null,
    changed: [assignmentPath, 'src/a.ts'],
    cwd: 'test',
    inputs: ['src/', 'test/'],
    complete: true,
    expireAtLock: false,
    red: false,
    confirmed: true,
    foreign: false,
  };
  const run = (id = '1'.repeat(32)) =>
    runTeamAggregate({
      run: id,
      now: () => clock,
      policy: async () => state.policy,
      vcs: { currentJob: async () => state.job, publisher: async () => state.publisher, markers },
      history: git
        ? aggregateHistory(git)
        : {
            publication: async () => state.publication,
            commits: async () => state.commits,
            paths: async () => state.changed,
          },
      async prepare(base, head) {
        if (!state.complete) return null;
        const plan = basePlan({
          base,
          adapter: { name: 'example', version: 1 },
          configuration: { digest, unknownPolicy: 'broad' },
          changed: git ? await changedPaths(git, base, head) : [assignmentPath, 'src/a.ts'],
          unknown: [],
          groups: [
            {
              group: 'all',
              steps: [
                testStep('test/a.ts', {
                  command: { tool: 'node', args: ['--test', 'a.ts'], cwd: state.cwd },
                  inputs: [...state.inputs].sort(),
                }),
              ],
            },
          ],
        });
        const binding = {
          head,
          tree: 'e'.repeat(40),
          base,
          package: 'example',
          contract: digest,
          profile: digest,
          basePlan: recordDigest(plan),
        };
        return {
          plan,
          binding,
          approval: digest,
          async execute(run) {
            const holder = text && JSON.parse(text).running;
            events.push(holder?.run === run ? 'execute' : 'unlocked');
            const checked: GreenRecord = {
              schemaVersion: 1,
              kind: 'green-record',
              run: state.foreign ? '9'.repeat(32) : run,
              mode: 'required',
              binding,
              approval: digest,
              scaffold: digest,
              finishedAt: now,
              steps: [{ step: plan.steps[0]!.id, record: digest }],
            };
            // Even a plausible receipt cannot turn a red verdict into permission to advance.
            return {
              verdict: state.red ? 'failed' : 'passed',
              checked,
              confirmedEnd: state.confirmed,
            };
          },
        };
      },
    });
  return {
    state,
    events,
    run,
    markers,
    setMarker(value: string) {
      text = value;
    },
  };
}

test('each admission refusal precedes locking and execution, with the exact threshold and covered scope as twin', async () => {
  const s = scenario();
  const refuse = async (reason: string) => {
    assert.deepEqual(await s.run(), { outcome: 'blocked', reason });
    assert.deepEqual(s.events, []);
  };
  s.state.job = null;
  await refuse('aggregate_context_invalid');
  s.state.job = job;
  s.state.commits = null;
  await refuse('since_not_ancestor');
  s.state.commits = [candidate];
  await refuse('aggregate_not_due');
  s.state.commits = [publication.commit, candidate];
  s.state.publication = null;
  await refuse('unassigned');
  s.state.publication = publication;
  s.state.publisher = null;
  await refuse('assignment_invalid');
  s.state.publisher = 'other-account';
  await refuse('assignment_invalid');
  s.state.publisher = 'toy-owner';
  s.state.policy = config(['next-owner']);
  await refuse('assignment_invalid');
  s.state.policy = config();
  s.state.complete = false;
  await refuse('breadth_unknown');
  s.state.complete = true;
  s.state.changed.push('removed.ts');
  await refuse('assignment_scope_exceeded');
  s.state.changed.pop();
  s.state.inputs.push('src-extra/a.ts');
  await refuse('assignment_scope_exceeded');
  s.state.inputs.pop();
  s.state.inputs.push(assignmentPath);
  await refuse('assignment_scope_exceeded');
  s.state.inputs.pop();
  s.state.cwd = 'test-extra';
  await refuse('assignment_scope_exceeded');
  s.state.cwd = 'test';
  assert.equal((await s.run()).outcome, 'advanced');
  assert.deepEqual(s.events, ['lock', 'execute', 'advance']);
});

test('scoped publication and renewal admit only the assignment path outside the grant', async (t) => {
  const git = toyRepository(t, { 'test/a.ts': '' });
  const initialBase = git.run('rev-parse', 'HEAD');
  const s = scenario(git);
  const publish = async (day: number, extra: Record<string, string> = {}) => {
    const validUntil = `2026-06-0${day}T00:00:00Z`;
    const assignment = { ...publication.assignment, initialBase, validUntil };
    git.commit({ [assignmentPath]: JSON.stringify(assignment), ...extra });
    const head = git.commit({ 'src/a.ts': `export const value = ${day};\n` });
    s.state.job = { ...job, candidate: head, job: String(day) };
    return s.run(String(day).repeat(32));
  };

  assert.equal((await publish(3)).outcome, 'advanced');
  assert.equal((await publish(4)).outcome, 'advanced');
  assert.deepEqual(await publish(5, { 'src-extra/a.ts': '' }), {
    outcome: 'blocked',
    reason: 'assignment_scope_exceeded',
  });
  assert.deepEqual(s.events, ['lock', 'execute', 'advance', 'lock', 'execute', 'advance']);
});

test('expiry during acquisition releases the holder before any listing or step', async () => {
  const s = scenario();
  s.state.expireAtLock = true;
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'assignment_invalid' });
  assert.deepEqual(s.events, ['lock', 'retain']);
});

test('racing contenders share the original snapshot and only the lock winner executes', async () => {
  const s = scenario();
  const answers = await Promise.all([s.run(), s.run('2'.repeat(32))]);
  assert.deepEqual(
    answers.map((answer) => (answer.outcome === 'advanced' ? 'advanced' : answer.reason)).sort(),
    ['advanced', 'marker_moved'],
  );
  assert.deepEqual(s.events, ['lock', 'execute', 'advance']);
  s.setMarker('{}');
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'marker_store_broken' });
});

test('uncertain execution holds the lock, red or unbound evidence frees it without skipping the window', async () => {
  const s = scenario();
  s.state.red = true;
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'not_green' });
  const failed = JSON.parse((await s.markers.read())!);
  assert.deepEqual([failed.start, failed.lastGreen, failed.running], [start, null, null]);
  s.state.red = false;
  s.state.foreign = true;
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'green_unbound' });
  s.state.foreign = false;
  s.state.confirmed = false;
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'end_unconfirmed' });
  assert.deepEqual(await s.run(), { outcome: 'blocked', reason: 'aggregate_running' });
  assert.deepEqual(s.events, [
    'lock',
    'execute',
    'retain',
    'lock',
    'execute',
    'retain',
    'lock',
    'execute',
  ]);
});
