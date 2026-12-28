import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { mergeCommit } from '@temrax/vcs-github';
import { repositoryHead, storeContract } from '@temrax/verify';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { decide, dependency, patch, source } from './review-content.ts';
import { CONFIG, git, onPlatform, type Platform } from './review-platform.ts';
import { gitPath } from './world.ts';

export const primaryRole = 'code-review';
export const otherRole = 'second-review';
export const protectedHelper = 'packages/b/src/z.ts';
export const otherSource = 'packages/c/src/w.ts';
export const upstreamEdit = { [dependency]: 'export const y = 4;\n' };
export const reviewGit = (p: Platform) => ({ repository: p.world.repository, git: gitPath() });

export async function callReview(
  p: Platform,
  action: 'status' | 'run',
  role = primaryRole,
  extra: string[] = [],
) {
  const args = p.args(action, extra);
  args[args.indexOf('--role') + 1] = role;
  assert.equal(await run(args, p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().role, role);
  return p.last();
}

export async function mergeReview(p: Platform) {
  const merged = await mergeCommit(reviewGit(p), p.tip, p.head);
  assert.ok('commit' in merged);
  return merged;
}

export async function watchApproval(p: Platform, paths = [source], roles = [primaryRole]) {
  const read = (...args: string[]) => git(p.world.repository, args);
  const entry = () => read('ls-tree', p.head, '--', source);
  const original = entry();
  assert.match(original, /^100644 blob [a-f0-9]+\t/u);
  const pr = (expected = paths) => {
    assert.equal(
      read('diff', '--name-only', p.tip + '...' + p.head),
      [...expected].sort().join('\n'),
    );
    assert.equal(entry(), original);
  };
  pr();
  const records = p.verdicts();
  const ref = read('rev-parse', 'refs/temrax/verdicts');
  const calls = p.api.calls;
  const record = (role = primaryRole) => {
    const found = records.find((v) => v.binding.assignment.role === role);
    assert.ok(found && found.schemaVersion === 4);
    assert.equal(found.binding.assignment.round, 1);
    return found;
  };
  const digest = (role = primaryRole) => governanceRecordDigest(record(role));
  const unchanged = () => {
    assert.equal(p.api.requests, roles.length);
    assert.equal(p.api.calls, calls);
    assert.equal(records.length, roles.length);
    assert.deepEqual(p.verdicts(), records);
    assert.equal(read('rev-parse', 'refs/temrax/verdicts'), ref);
  };
  const fields: { contract?: string } = {};
  const extra: string[] = [];
  const order = async (head: ReturnType<typeof repositoryHead>) => {
    fields.contract = await storeContract(
      { ...reviewGit(p), ref: 'refs/temrax/contracts' },
      head,
      [],
    );
    extra.push('--contract', p.world.file('changed-order.json', JSON.stringify(head)));
  };
  const gate = async (expected: string[]) => {
    const decision = await decide(p, fields);
    assert.deepEqual(
      decision.required.assignments,
      roles.map((role) => ({ role, paths: true, tags: [] })),
    );
    assert.deepEqual(
      decision.inputs.verdicts,
      [...expected].sort(),
      JSON.stringify(decision.reasons),
    );
    unchanged();
    return decision;
  };
  await gate(roles.map((role) => digest(role)));
  const keep = async () => {
    const status = await callReview(p, 'status', primaryRole, extra);
    assert.deepEqual(status.plan, { status: 'current', round: 1, digest: digest() });
    unchanged();
    const merged = await mergeReview(p);
    const decision = await gate([digest()]);
    assert.equal(decision.subject.tree, merged.tree);
    const again = await callReview(p, 'run', primaryRole, extra);
    assert.equal(again.status, 'current');
    assert.equal(again.record.digest, digest());
    assert.deepEqual(again.report, { status: 'repeated' });
    unchanged();
    return merged.commit;
  };
  const stale = async (path: string, role = primaryRole, counted: string[] = []) => {
    const decision = await gate(counted);
    assert.ok(
      decision.reasons.some(
        (r) => r.code === 'record_stale' && r.record === digest(role) && r.role === role,
      ),
    );
    const { plan } = await callReview(p, 'status', role, extra);
    assert.deepEqual([plan.status, plan.round, plan.delta], ['review', 2, [path]]);
    unchanged();
  };
  const integrate = async (files: Record<string, string>) => {
    const base = p.tip;
    p.tip = p.commitOn(base, files);
    assert.equal(read('diff', '--name-only', base, p.tip), Object.keys(files).sort().join('\n'));
    p.head = (await mergeReview(p)).commit;
    assert.equal(read('merge-base', p.tip, p.head), p.tip);
    pr();
  };
  return { pr, record, digest, order, keep, stale, integrate };
}

export async function scopedReview(
  t: TestContext,
  paths: string[] | 'repository',
  other: string[],
  edits: Record<string, string> = patch,
) {
  const required = [
    { role: primaryRole, paths },
    ...other.map((path) => ({ role: otherRole, paths: [path] })),
  ];
  const assignments = [...CONFIG.router.assignments, { role: otherRole, profiles: ['sol'] }];
  const familyPolicy = [...CONFIG.review.familyPolicy, { role: otherRole, policy: 'other-family' }];
  const second = { role: otherRole, tags: ['security'] };
  assert.deepEqual(repositoryHead().risks, []);
  const p = onPlatform(t, {
    ...CONFIG,
    router: { ...CONFIG.router, assignments },
    review: { ...CONFIG.review, required, familyPolicy, second },
  });
  p.tip = p.commitOn(p.world.base, {
    [source]: 'export const x = 0;\n',
    [dependency]: 'export const y = 1;\n',
    [protectedHelper]: 'export const z = 1;\n',
    [otherSource]: 'export const w = 0;\n',
  });
  p.head = p.commitOn(p.tip, edits);
  assert.equal((await callReview(p, 'run')).status, 'written');
  return p;
}
