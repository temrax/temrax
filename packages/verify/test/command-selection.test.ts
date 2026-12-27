import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  admitPlan,
  baseConfiguration,
  basePlan,
  canonicalJson,
  canonicalText,
  changedPaths,
  localEvidenceStore,
  planBinding,
  planChange,
  planScaffold,
  readCommandChange,
  recordDigest,
  storeApproval,
  VerifyRefusal,
  type ApprovalStore,
} from '../src/index.ts';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { commandPlanMatches, commandStep } from '../src/command-selection.ts';
import { checkGreenRecord } from '../src/green-record.ts';
import { approvalOf, decisions, withTeamApprovals } from './support/approved.ts';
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

  // Missing always-run unscoped command and tampered step body are both rejected.
  const withSmoke = JSON.stringify({
    schemaVersion: 10,
    evidence: {
      stack: {
        adapter: 'command',
        commands: [
          ...commands,
          { name: 'smoke', tool: 'tool', format: 'junit-xml', reports: 'stdout' },
        ],
      },
    },
  });
  const smokeBase = git.commit({ 'temrax.config.json': withSmoke });
  const smokeConfig = await baseConfiguration(git, smokeBase);
  const smokeHead = git.commit({ 'web/b': 'b' });
  const smokeChanged = await changedPaths(git, smokeBase, smokeHead);
  const smokePlan = (
    groups: readonly { group: string; steps: ReturnType<typeof commandStep>[] }[],
  ) =>
    basePlan({
      base: smokeBase,
      configuration: {
        digest: smokeConfig.digest,
        unknownPolicy: smokeConfig.settings.verify.unknown,
      },
      adapter: { name: 'command', version: 1 },
      changed: smokeChanged,
      unknown: [],
      groups,
    });
  assert.ok(
    commandPlanMatches(
      smokePlan([
        { group: 'web', steps: [commandStep('web')] },
        { group: 'smoke', steps: [commandStep('smoke')] },
      ]),
      smokeConfig,
      smokeChanged,
    ),
  );
  // Missing always-run smoke step.
  assert.ok(
    !commandPlanMatches(
      smokePlan([{ group: 'web', steps: [commandStep('web')] }]),
      smokeConfig,
      smokeChanged,
    ),
  );
  // Tampered step body (altered args -> different step identity).
  const tamperedWeb = {
    ...commandStep('web'),
    command: { ...commandStep('web').command, args: ['--report=.temrax/reports/other.json'] },
  };
  assert.ok(
    !commandPlanMatches(
      smokePlan([
        { group: 'web', steps: [tamperedWeb] },
        { group: 'smoke', steps: [commandStep('smoke')] },
      ]),
      smokeConfig,
      smokeChanged,
    ),
  );
});

test('unscoped projects preserve exact v1 plan bytes and scoped plans remain v1 (V60-07, V60-05)', async (t) => {
  const unscoped = JSON.stringify({
    schemaVersion: 10,
    evidence: {
      stack: {
        adapter: 'command',
        commands: [
          { name: 'backend', tool: 'tool', format: 'junit-xml', reports: 'stdout' },
          { name: 'web', tool: 'tool', format: 'junit-xml', reports: 'stdout' },
        ],
      },
    },
  });
  const git = toyRepository(t, { 'temrax.config.json': unscoped, 'docs/toy.md': '1\n2\n3\n' });
  const base = git.run('rev-parse', 'HEAD');
  const head = git.commit({ 'web/a': 'a' });
  const config = await baseConfiguration(git, base);
  const changed = await changedPaths(git, base, head);
  const actual = basePlan({
    base,
    configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
    adapter: { name: 'command', version: 1 },
    changed,
    unknown: [],
    groups: ['backend', 'web'].map((group) => ({ group, steps: [commandStep(group)] })),
  });
  // Independently constructed pre-V1.60a literal v1 BasePlan structure.
  const literalStep = (name: string) => ({
    label: name,
    class: 'test' as const,
    testKind: 'project',
    runner: 'command',
    members: [`.temrax/commands/${name}`],
    command: { tool: `command-${name}`, cwd: '.', args: [`--report=.temrax/reports/${name}.json`] },
    inputs: 'repository' as const,
    outputs: [`.temrax/reports/${name}.json`],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  });
  const expected = basePlan({
    base,
    configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
    adapter: { name: 'command', version: 1 },
    changed,
    unknown: [],
    groups: [
      { group: 'backend', steps: [literalStep('backend')] },
      { group: 'web', steps: [literalStep('web')] },
    ],
  });
  assert.equal(canonicalJson(actual), canonicalJson(expected));
  assert.equal(recordDigest(actual), recordDigest(expected));
  assert.equal(parseVerifyRecord(canonicalJson(actual), 'base-plan').schemaVersion, 1);

  // V60-05: unknown selection keeps all commands under broad and refuses selection_unknown under block.
  const headTree = git.run('rev-parse', `${head}^{tree}`);
  for (const policy of ['broad', 'block'] as const) {
    const policyText = JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { unknown: policy },
        stack: {
          adapter: 'command',
          commands: [
            { name: 'backend', tool: 'tool', format: 'junit-xml', reports: 'stdout' },
            { name: 'web', tool: 'tool', format: 'junit-xml', reports: 'stdout' },
          ],
        },
      },
    });
    const policyBase = git.commit({ 'temrax.config.json': policyText });
    const policyHead = git.commit({ 'web/a': `a-${policy}` });
    const policyConfig = await baseConfiguration(git, policyBase);
    const policyChanged = await changedPaths(git, policyBase, policyHead);
    const policyTree = git.run('rev-parse', `${policyHead}^{tree}`);
    const adapter = {
      describe: async () => ({
        outcome: 'answered' as const,
        output: {
          adapter: 'command',
          adapterVersion: 1,
          pathClasses: ['project'],
          testKinds: ['project'],
          runners: [{ runner: 'command', runnerVersion: 1 }],
          riskClasses: [],
          fixed: [],
        },
      }),
      layout: async (paths: readonly string[]) => ({
        outcome: 'answered' as const,
        output: { classes: paths.map((path) => ({ path, class: 'project' })) },
      }),
      affected: async () => ({
        outcome: 'answered' as const,
        output: {
          tests: [
            { path: '.temrax/commands/backend', testKind: 'project' },
            { path: '.temrax/commands/web', testKind: 'project' },
          ],
          groups: [
            { group: 'backend', members: ['.temrax/commands/backend'] },
            { group: 'web', members: ['.temrax/commands/web'] },
          ],
          unknown: [...policyChanged],
        },
      }),
      steps: async (groups: readonly { group: string }[]) => ({
        outcome: 'answered' as const,
        output: {
          steps: groups.map(({ group }) => ({
            group,
            step: commandStep(group),
            qualification: { outcome: 'qualified' as const, reason: null },
            listing: null,
            report: { path: `.temrax/reports/${group}.json`, stdout: false },
          })),
        },
      }),
      inventory: async () => ({ outcome: 'refused' as const, reason: 'invalid_request' as const }),
      evidence: async () => ({ outcome: 'refused' as const, reason: 'invalid_request' as const }),
    };
    const planned = await planChange({
      adapter,
      base: policyBase,
      tree: policyTree,
      treePaths: ['temrax.config.json', 'web/a'],
      changed: policyChanged,
      configuration: { digest: policyConfig.digest, unknownPolicy: policy },
      profile: toyProfile,
      contract: toyContract(),
      graphs: { sources: [], cache: null },
    });
    assert.equal(planned.outcome, 'planned');
    assert.deepEqual(
      planned.basePlan.groups.map((g) => g.group),
      ['backend', 'web'],
    );
    const binding = planBinding({
      head: policyHead,
      tree: policyTree,
      base: policyBase,
      contract: toyContract(),
      profile: toyProfile,
      basePlan: planned.basePlan,
    });
    const scaffold = planScaffold({
      binding,
      basePlan: planned.basePlan,
      inventory: toyInventory(['backend', 'web']),
    });
    const store: ApprovalStore = { ...git, ref: policyConfig.settings.git.approvalRef };
    const approvalDigest = await storeApproval(store, {
      contract: toyContract(),
      basePlan: planned.basePlan,
      scaffold,
      approval: approvalOf(scaffold, {
        decisions: scaffold.groups.map((group) => ({
          group: group.group,
          decision: 'run' as const,
          reason: 'broad' as const,
          evidence: [{ path: 'docs/toy.md', line: 3 }],
        })),
      }),
    });
    const admitted = await admitPlan({
      candidate: git,
      store,
      approval: approvalDigest,
      base: policyBase,
      contract: toyContract(),
      profile: toyProfile,
      basePlan: planned.basePlan,
      inventory: toyInventory(['backend', 'web']),
      layout: policyChanged.map((path) => ({ path, class: 'project' })),
      enforcing: [],
    });
    if (policy === 'block') {
      assert.equal(admitted.outcome, 'refused');
      assert.equal(admitted.reason, 'selection_unknown');
    } else {
      assert.equal(admitted.outcome, 'admitted');
    }
  }
  assert.ok(headTree);
});

test('team admission refuses an excluded owner of a shared change before execution', async (t) => {
  const names = ['backend', 'web'];
  const commands = names.map((name) => ({
    name,
    paths: ['shared/'],
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    ...withTeamApprovals.configuration,
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const candidate = toyRepository(t, { 'temrax.config.json': text, 'docs/toy.md': '1\n2\n3\n' });
  const base = candidate.run('rev-parse', 'HEAD');
  const head = candidate.commit({ 'shared/a': 'changed\n' });
  const config = await baseConfiguration(candidate, base);
  const store = { ...candidate, ref: config.settings.git.approvalRef };
  const contract = toyContract();
  const inventory = toyInventory(names);
  const plan = basePlan({
    base,
    configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
    adapter: { name: 'command', version: 1 },
    changed: ['shared/a'],
    unknown: [],
    groups: names.map((group) => ({ group, steps: [commandStep(group)] })),
  });
  const binding = planBinding({
    head,
    tree: candidate.run('rev-parse', 'HEAD^{tree}'),
    base,
    contract,
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const admit = async (backend: 'exclude' | 'run') => {
    const record = approvalOf(scaffold, {
      decisions: decisions(scaffold, { backend, web: 'run' }),
    });
    const approval = await storeApproval(store, {
      contract,
      basePlan: plan,
      scaffold,
      approval: withTeamApprovals.approval!(record),
    });
    return admitPlan({
      candidate,
      store,
      approval,
      base,
      contract,
      profile: toyProfile,
      basePlan: plan,
      inventory,
      layout: [{ path: 'shared/a', class: 'project' }],
      enforcing: [],
    });
  };
  assert.deepEqual(await admit('exclude'), { outcome: 'refused', reason: 'uncovered_step' });
  assert.equal((await admit('run')).outcome, 'admitted');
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

test('only an explicitly bound full command plan survives a recovered web diff', async (t) => {
  const commands = ['web', 'api'].map((name) => ({
    name,
    paths: [name + '/'],
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const git = toyRepository(t, { 'temrax.config.json': text });
  const base = git.run('rev-parse', 'HEAD');
  const config = await baseConfiguration(git, base);
  const changed = ['web/a'];
  const plan = (name: string, groups: string[]) =>
    basePlan({
      base,
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name, version: 1 },
      changed,
      unknown: [],
      groups: groups.map((group) => ({ group, steps: [commandStep(group)] })),
    });
  const full = plan('command-full', ['web', 'api']);
  assert.ok(commandPlanMatches(full, config, changed));
  assert.ok(commandPlanMatches(full, config, changed, true));
  assert.ok(!commandPlanMatches(plan('command-full', ['web']), config, changed));
  assert.ok(!commandPlanMatches(plan('command', ['web', 'api']), config, changed));
  assert.ok(!commandPlanMatches(plan('command', ['web']), config, changed, true));
  assert.ok(commandPlanMatches(plan('command', ['web']), config, changed));
});

test('the gate checks every required step of an ordinary shared command run', async (t) => {
  const commands = ['backend', 'web'].map((name) => ({
    name,
    paths: ['shared/'],
    tool: 'tool',
    format: 'junit-xml',
    reports: 'stdout',
  }));
  const text = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands } },
  });
  const git = toyRepository(t, { 'temrax.config.json': text });
  const base = git.run('rev-parse', 'HEAD');
  const head = git.commit({ 'shared/a': 'new' });
  const config = await baseConfiguration(git, base);
  const store = { ...git, ref: config.settings.git.approvalRef };
  const contract = toyContract();
  const root = mkdtempSync(join(tmpdir(), 'temrax-ordinary-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = localEvidenceStore(root);
  const check = async (names: string[], omit: boolean) => {
    const plan = basePlan({
      base,
      configuration: { digest: config.digest, unknownPolicy: config.settings.verify.unknown },
      adapter: { name: 'command', version: 1 },
      changed: ['shared/a'],
      unknown: [],
      groups: names.map((group) => ({ group, steps: [commandStep(group)] })),
    });
    const binding = planBinding({
      head,
      tree: git.run('rev-parse', head + '^{tree}'),
      base,
      contract,
      profile: toyProfile,
      basePlan: plan,
    });
    const scaffold = planScaffold({ binding, basePlan: plan, inventory: toyInventory(names) });
    const approval = await storeApproval(store, {
      contract,
      basePlan: plan,
      scaffold,
      approval: approvalOf(scaffold, {
        decisions: decisions(
          scaffold,
          Object.fromEntries(names.map((name) => [name, 'run' as const])),
        ),
      }),
    });
    const green = await evidence.put(
      Buffer.from(
        canonicalText({
          schemaVersion: 1,
          kind: 'green-record',
          binding,
          scaffold: recordDigest(scaffold),
          approval,
          run: '0'.repeat(32),
          mode: 'required',
          finishedAt: '2026-12-23T20:00:00Z',
          steps: plan.steps
            .filter((step) => !omit || step.label !== 'backend')
            .map(({ id }, i) => ({ step: id, record: String(i + 1).repeat(64) })),
        }),
      ),
    );
    return checkGreenRecord({ store, evidence, journal: root }, green);
  };
  const required = ['backend', 'web'];
  const missing = await check(required, true);
  assert.equal(missing.outcome, 'invalid');
  assert.equal(missing.reason, 'uncovered_step');
  assert.equal(missing.detail.length, 1);
  const incomplete = await check(['web'], false);
  assert.equal(incomplete.outcome, 'invalid');
  assert.equal(incomplete.reason, 'unbound_record');
  const complete = await check(required, false);
  assert.equal(complete.outcome, 'invalid');
  assert.equal(complete.reason, 'receipt_broken'); // Only the deliberately absent receipts remain.
});
