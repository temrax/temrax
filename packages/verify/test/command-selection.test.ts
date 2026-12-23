import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  baseConfiguration,
  basePlan,
  canonicalText,
  changedPaths,
  localEvidenceStore,
  planBinding,
  planScaffold,
  readCommandChange,
  recordDigest,
  storeApproval,
  VerifyRefusal,
  type ApprovalStore,
} from '../src/index.ts';
import { commandPlanMatches, commandStep } from '../src/command-selection.ts';
import { checkGreenRecord } from '../src/green-record.ts';
import { approvalOf, decisions } from './support/approved.ts';
import { toyContract, toyInventory, toyProfile, toyRepository } from './support/world.ts';

test('the bound change determines exactly which command steps a green plan must name', async (t) => {
  const commands = ['backend', 'web'].map((name) => ({
    name,
    paths: [name + '/', 'shared/'].sort(),
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const git = toyRepository(t, { 'temrax.config.json': text, 'backend/a': 'a' });
  const base = git.run('rev-parse', 'HEAD');
  const config = await baseConfiguration(git, base);
  const plan = (changed: string[], ...names: string[]) =>
    basePlan({
      base,
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name: 'command', version: 1 },
      changed,
      unknown: [],
      groups: names.map((group) => ({ group, steps: [commandStep(group)] })),
    });
  const head = git.commit({ 'web/a': 'a' });
  const web = await changedPaths(git, base, head);
  const unavailable = async (): Promise<never> => {
    throw new VerifyRefusal('git_failed');
  };
  const change = (list: typeof changedPaths) =>
    readCommandChange(git, base, head, config.settings.stack, list);
  const recovered = await change(unavailable);
  assert.deepEqual(recovered.changed, ['web/a']);
  assert.deepEqual(
    recovered.commands.run.map((entry) => entry.name),
    ['backend', 'web'],
  );
  assert.deepEqual(
    (await change(changedPaths)).commands.run.map((entry) => entry.name),
    ['web'],
  );
  assert.ok(commandPlanMatches(plan(web, 'web'), config, web));
  assert.ok(!commandPlanMatches(plan(web, 'backend'), config, web));
  assert.ok(!commandPlanMatches(plan(web, 'backend', 'web'), config, web));
  git.run('rm', 'backend/a');
  const rename = await changedPaths(git, base, git.commit({}));
  assert.deepEqual(rename, ['backend/a', 'web/a']);
  assert.ok(commandPlanMatches(plan(rename, 'backend', 'web'), config, rename));
  assert.ok(!commandPlanMatches(plan(rename, 'web'), config, rename));
  assert.ok(!commandPlanMatches(plan(web, 'web'), config, rename));
  const rules = ['temrax.config.json'];
  assert.ok(commandPlanMatches(plan(rules, 'backend', 'web'), config, rules));
  assert.ok(!commandPlanMatches(plan(rules, 'web'), config, rules));
});

test('a scoped command required by the base cannot be waived through a smaller approval', async (t) => {
  const commands = ['backend', 'web'].map((name) => ({
    name,
    paths: [name + '/', 'shared/'].sort(),
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const git = toyRepository(t, { 'temrax.config.json': text, 'docs/toy.md': '1\n2\n3\n' });
  const base = git.run('rev-parse', 'HEAD');
  const head = git.commit({ 'shared/a': 'changed\n' });
  const config = await baseConfiguration(git, base);
  const store: ApprovalStore = { ...git, ref: config.settings.git.approvalRef };
  const contract = toyContract();
  const plan = basePlan({
    base,
    configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
    adapter: { name: 'command', version: 1 },
    changed: ['shared/a'],
    unknown: [],
    groups: ['backend', 'web'].map((group) => ({ group, steps: [commandStep(group)] })),
  });
  const binding = planBinding({
    head,
    tree: git.run('rev-parse', `${head}^{tree}`),
    base,
    contract,
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({
    binding,
    basePlan: plan,
    inventory: toyInventory(['backend', 'web']),
  });
  const scaffoldDigest = recordDigest(scaffold);
  const waivedApproval = approvalOf(scaffold, {
    decisions: decisions(scaffold, { backend: 'exclude', web: 'run' }),
  });
  const waivedDigest = await storeApproval(store, {
    contract,
    basePlan: plan,
    scaffold,
    approval: waivedApproval,
  });
  const fullApproval = approvalOf(scaffold, {
    decisions: decisions(scaffold, { backend: 'run', web: 'run' }),
  });
  const fullDigest = await storeApproval(store, {
    contract,
    basePlan: plan,
    scaffold,
    approval: fullApproval,
  });
  const evidenceRoot = mkdtempSync(join(tmpdir(), 'temrax-cmd-green-'));
  t.after(() => rmSync(evidenceRoot, { recursive: true, force: true }));
  const evidence = localEvidenceStore(evidenceRoot);
  const backendStep = plan.steps.find((step) => step.label === 'backend')!.id;
  const webStep = plan.steps.find((step) => step.label === 'web')!.id;
  const writeGreen = (approval: string, steps: string[]) =>
    evidence.put(
      Buffer.from(
        canonicalText({
          schemaVersion: 1,
          kind: 'green-record',
          binding,
          scaffold: scaffoldDigest,
          approval,
          run: '0'.repeat(32),
          mode: 'required',
          steps: [...steps].sort().map((step, index) => ({
            step,
            record: String(index + 1).repeat(64),
          })),
          finishedAt: '2026-12-23T20:00:00Z',
        }),
        'utf8',
      ),
    );
  const waivedGreen = await writeGreen(waivedDigest, [webStep]);
  const refused = await checkGreenRecord({ store, evidence, journal: evidenceRoot }, waivedGreen);
  assert.deepEqual(refused, {
    outcome: 'invalid',
    reason: 'uncovered_step',
    detail: [backendStep],
  });
  // Counterpart: including both required steps clears step coverage (only dummy receipts remain).
  const fullGreen = await writeGreen(fullDigest, [backendStep, webStep]);
  const covered = await checkGreenRecord({ store, evidence, journal: evidenceRoot }, fullGreen);
  assert.equal(covered.outcome, 'invalid');
  assert.equal(covered.reason, 'receipt_broken');
});
