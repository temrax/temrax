// Tests for `handleAgentSaveAction`: byte-for-byte parity with the CLI commands across config
// versions 10 and 11, stale-fingerprint rejection, server-enforced confirmation before ending a
// review or expanding provider data releases, exact Git next-step lines without touching main,
// and closed-action refusal parity.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fingerprintOf } from '../src/agents/read.ts';
import { EXIT } from '../src/outcome.ts';
import { criterionLine } from '../src/procedure.ts';
import { handleAgentSaveAction } from '../src/ui/save-action.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const configOf = (project: Project) =>
  readFileSync(join(project.folder, 'temrax.config.json'), 'utf8');
const headOf = (project: Project) =>
  execFileSync(gitPath(), ['-C', project.folder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const statusOf = (project: Project) =>
  execFileSync(gitPath(), ['-C', project.folder, 'status', '--short'], { encoding: 'utf8' }).trim();

function v10Config() {
  return {
    schemaVersion: 10,
    operation: { mode: 'single-user' },
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: {
      gate: { effectLevel: 'required' },
      verdict: { effectLevel: 'required' },
    },
    router: {
      route: 'subscription-only',
      maxBudgetUsd: 10,
      budgetPolicy: 'stop',
      timeoutMs: 1_800_000,
      assignments: [{ role: 'review', profiles: ['sol-xhigh'] }],
    },
    models: [
      { id: 'sol-xhigh', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' },
      {
        id: 'astra-high',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: 'opus-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'high',
      },
    ],
    agents: [
      { agent: 'implementer', client: 'codex', profiles: ['astra-high'] },
      { agent: 'helper', client: 'claude-code', callerModel: true, profiles: ['opus-high'] },
    ],
    review: {
      required: [{ role: 'review', paths: 'repository' }],
      familyMode: 'cross-family',
      familyPolicy: [{ role: 'review', policy: 'other-family' }],
    },
    security: {
      providerData: [
        {
          provider: 'openai',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
          exclude: ['secrets/**'],
        },
      ],
    },
    observation: {
      collectAfterDelivery: false,
      measurementLine: true,
    },
  };
}

function v11Config() {
  return {
    ...v10Config(),
    schemaVersion: 11,
    operation: { mode: 'single-user', merge: 'owner' },
  };
}

const targetOf = (project: Project) => ({
  repository: project.folder,
  git: gitPath(),
  host: project.host,
});

test('save action produces byte-for-byte identical temrax.config.json to CLI across edit kinds on v10 and v11', async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly base: () => Record<string, unknown>;
    readonly cliArgs: (expect: string) => readonly string[];
    readonly payload: (expect: string) => Record<string, unknown>;
  }[] = [
    {
      name: 'v10 cell + fallback edit',
      base: v10Config,
      cliArgs: (fp) => [
        'agents',
        'set',
        '--agent',
        'implementer',
        '--client',
        'codex',
        '--models',
        'gpt-6.3-astra:xhigh,gpt-6.1-sol:high',
        '--expect',
        fp,
      ],
      payload: (fp) => ({
        kind: 'set',
        expect: fp,
        edits: [
          {
            agent: 'implementer',
            client: 'codex',
            models: ['gpt-6.3-astra:xhigh', 'gpt-6.1-sol:high'],
          },
        ],
      }),
    },
    {
      name: 'v11 new agent + remove agent preserves operation.merge and collectAfterDelivery',
      base: v11Config,
      cliArgs: (fp) => [
        'agents',
        'set',
        '--agent',
        'tester',
        '--client',
        'antigravity',
        '--models',
        'caller,gemini-4-neon:high',
        '--agent',
        'helper',
        '--client',
        'claude-code',
        '--remove',
        '--expect',
        fp,
      ],
      payload: (fp) => ({
        kind: 'set',
        expect: fp,
        edits: [
          {
            agent: 'tester',
            client: 'antigravity',
            callerModel: true,
            models: ['gemini-4-neon:high'],
          },
          { agent: 'helper', client: 'claude-code', remove: true },
        ],
      }),
    },
    {
      name: 'v11 payment, limits and provider data release (confirmed)',
      base: v11Config,
      cliArgs: (fp) => [
        'agents',
        'set',
        '--pay',
        'api',
        '--budget',
        '25',
        '--at-budget',
        'warn',
        '--timeout',
        '45',
        '--share',
        'google:review:base,candidate:no-attachments',
        '--expect',
        fp,
      ],
      payload: (fp) => ({
        kind: 'set',
        expect: fp,
        confirmed: true,
        pay: 'api',
        budget: 25,
        atBudget: 'warn',
        timeoutMinutes: 45,
        shares: [
          {
            provider: 'google',
            operations: ['review'],
            sides: ['base', 'candidate'],
            attachments: false,
          },
        ],
      }),
    },
    {
      name: 'v11 review pairing via agents review (confirmed)',
      base: v11Config,
      cliArgs: (fp) => [
        'agents',
        'review',
        '--written-by',
        'anthropic',
        '--by',
        'openai',
        '--written-by',
        'openai',
        '--by',
        'google',
        '--expect',
        fp,
      ],
      payload: (fp) => ({
        kind: 'review',
        expect: fp,
        confirmed: true,
        rows: [
          { writtenBy: 'anthropic', by: ['openai'] },
          { writtenBy: 'openai', by: ['google'] },
        ],
      }),
    },
    {
      name: 'v10 sub-cent budget 0.0000001 matches CLI decimal notation byte-for-byte',
      base: () => verifyOnly,
      cliArgs: (fp) => ['agents', 'set', '--budget', '0.0000001', '--expect', fp],
      payload: (fp) => ({
        kind: 'set',
        expect: fp,
        confirmed: true,
        budget: 0.0000001,
      }),
    },
    {
      name: 'v10 setup via agents apply (confirmed)',
      base: () => verifyOnly,
      cliArgs: (fp) => [
        'agents',
        'apply',
        '--setup',
        'review',
        '--writers',
        'claude',
        '--expect',
        fp,
      ],
      payload: (fp) => ({
        kind: 'apply',
        expect: fp,
        confirmed: true,
        setup: 'review',
        writers: ['claude'],
      }),
    },
  ];

  for (const item of cases) {
    const cliProject = makeProject(t, item.base());
    const uiProject = makeProject(t, item.base());
    const beforeHead = headOf(uiProject);
    const fp = fingerprintOf(configOf(cliProject));
    assert.equal(fp, fingerprintOf(configOf(uiProject)), item.name);

    const cliRes = await cliProject.run(...item.cliArgs(fp), '--repository', cliProject.folder);
    assert.equal(cliRes.exit, EXIT.passed, `${item.name}: ${cliRes.text}`);

    const uiRes = await handleAgentSaveAction(item.payload(fp), targetOf(uiProject));
    assert.equal(uiRes.status, 200, `${item.name}: ${JSON.stringify(uiRes)}`);
    assert.equal(uiRes.body.ok, true);

    assert.equal(configOf(uiProject), configOf(cliProject), `${item.name}: byte-for-byte mismatch`);
    assert.equal(headOf(uiProject), beforeHead, `${item.name}: must not commit`);
    assert.equal(statusOf(uiProject), 'M temrax.config.json', `${item.name}: only config changes`);
  }
});

test('stale or missing expect rejects without writing', async (t) => {
  const project = makeProject(t, v11Config());
  const before = configOf(project);

  const missing = await handleAgentSaveAction(
    { kind: 'set', timeoutMinutes: 40 },
    targetOf(project),
  );
  assert.equal(missing.status, 400);
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.code, 'missing_option');
  assert.equal(configOf(project), before);

  const stale = await handleAgentSaveAction(
    { kind: 'set', expect: '000000000000', timeoutMinutes: 40 },
    targetOf(project),
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.body.ok, false);
  assert.equal(stale.body.code, 'config_changed');
  assert.equal(configOf(project), before);
});

test('ending a review or expanding provider data release requires separate confirmation', async (t) => {
  const project = makeProject(t, v11Config());
  const before = configOf(project);
  const fp = fingerprintOf(before);

  // 1. Expanding provider data release without confirmation stops before writing.
  const shareUnconfirmed = await handleAgentSaveAction(
    {
      kind: 'set',
      expect: fp,
      shares: [
        {
          provider: 'google',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
      ],
    },
    targetOf(project),
  );
  assert.equal(shareUnconfirmed.status, 409);
  assert.equal(shareUnconfirmed.body.ok, false);
  assert.equal(shareUnconfirmed.body.code, 'confirmation_required');
  assert.ok('warnings' in shareUnconfirmed.body && shareUnconfirmed.body.warnings.length > 0);
  assert.equal(configOf(project), before);

  // 2. Ending a review via agents set without confirmation stops before writing.
  const endReviewUnconfirmed = await handleAgentSaveAction(
    {
      kind: 'set',
      expect: fp,
      edits: [{ agent: 'review', remove: true }],
    },
    targetOf(project),
  );
  assert.equal(endReviewUnconfirmed.status, 409);
  assert.equal(endReviewUnconfirmed.body.ok, false);
  assert.equal(endReviewUnconfirmed.body.code, 'confirmation_required');
  assert.ok(
    'warnings' in endReviewUnconfirmed.body &&
      endReviewUnconfirmed.body.warnings.some((w) => w.includes('Review turns off')),
  );
  assert.equal(configOf(project), before);

  // 3. Ending a review via agents apply --setup verify without confirmation stops before writing.
  const applyVerifyUnconfirmed = await handleAgentSaveAction(
    {
      kind: 'apply',
      expect: fp,
      setup: 'verify',
    },
    targetOf(project),
  );
  assert.equal(applyVerifyUnconfirmed.status, 409);
  assert.equal(applyVerifyUnconfirmed.body.ok, false);
  assert.equal(applyVerifyUnconfirmed.body.code, 'confirmation_required');
  assert.equal(configOf(project), before);

  // 4. Explicit confirmation succeeds and writes.
  const shareConfirmed = await handleAgentSaveAction(
    {
      kind: 'set',
      expect: fp,
      confirmed: true,
      shares: [
        {
          provider: 'google',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
      ],
    },
    targetOf(project),
  );
  assert.equal(shareConfirmed.status, 200);
  assert.equal(shareConfirmed.body.ok, true);
  assert.notEqual(configOf(project), before);
});

test('saved response includes Not in effect yet with exact criteria Git lines and leaves main untouched', async (t) => {
  const project = makeProject(t, v11Config());
  const runGit = (...args: string[]) =>
    execFileSync(
      gitPath(),
      [
        '-C',
        project.folder,
        '-c',
        'user.name=Example',
        '-c',
        'user.email=e@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8', stdio: 'pipe' },
    );

  writeFileSync(join(project.folder, 'AGENTS.md'), `Use \`${criterionLine}\` here.\n`);
  runGit('add', 'AGENTS.md');
  runGit('commit', '--quiet', '-m', 'add criteria instructions');
  runGit('push', '--quiet', 'origin', 'trunk');
  const mainBefore = runGit('rev-parse', 'origin/trunk').trim();

  const fp = fingerprintOf(configOf(project));
  const res = await handleAgentSaveAction(
    { kind: 'set', expect: fp, timeoutMinutes: 35 },
    targetOf(project),
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.inEffect, false);
  assert.match(res.body.delivery[0] ?? '', /^Not in effect yet\./u);
  assert.ok(
    res.body.delivery.some((line) =>
      line.includes(
        'git commit -m "Set who reviews changes" -m "Criterion none: only Temrax settings" temrax.config.json',
      ),
    ),
  );
  assert.equal(runGit('rev-parse', 'origin/trunk').trim(), mainBefore);

  // On a feature branch with product work, Criterion none is omitted.
  runGit('checkout', '--', 'temrax.config.json');
  runGit('switch', '-c', 'feature/app');
  writeFileSync(join(project.folder, 'app.js'), 'export const n = 1;\n');
  runGit('add', 'app.js');
  runGit('commit', '--quiet', '-m', 'Add app code');
  const fpFeature = fingerprintOf(configOf(project));
  const resFeature = await handleAgentSaveAction(
    { kind: 'set', expect: fpFeature, timeoutMinutes: 35 },
    targetOf(project),
  );
  assert.equal(resFeature.status, 200);
  assert.equal(resFeature.body.ok, true);
  assert.ok(
    resFeature.body.delivery.some((line) =>
      line.includes('git commit -m "Set who reviews changes" temrax.config.json'),
    ),
  );
  assert.ok(!resFeature.body.delivery.some((line) => line.includes('Criterion none')));
});

test('rejects closed-list violations and preserves exact CLI refusal sentences without writing', async (t) => {
  const project = makeProject(t, v11Config());
  const before = configOf(project);
  const fp = fingerprintOf(before);

  for (const bad of [
    null,
    [],
    { kind: 'exec', expect: fp },
    { kind: 'set', expect: fp, repository: '/elsewhere', timeoutMinutes: 30 },
    { kind: 'set', expect: fp, edits: [{ agent: '--repository', models: ['gpt-6.1-sol:high'] }] },
    { kind: 'set', expect: fp, timeoutMinutes: 0 },
    { kind: 'set', expect: fp, budget: -1 },
  ]) {
    const res = await handleAgentSaveAction(bad, targetOf(project));
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.equal(res.body.ok, false);
    assert.equal(configOf(project), before);
  }

  // Exact refusal sentence parity with CLI on client/router conflict.
  const cliConflict = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    '--agent',
    'implementer',
    '--models',
    'gpt-6.1-sol:high',
    '--expect',
    fp,
  );
  assert.equal(cliConflict.exit, EXIT.refused);
  const cliJson = JSON.parse(cliConflict.text) as { refusal: string; message: string };

  const uiConflict = await handleAgentSaveAction(
    {
      kind: 'set',
      expect: fp,
      edits: [{ agent: 'implementer', models: ['gpt-6.1-sol:high'] }],
    },
    targetOf(project),
  );
  assert.equal(uiConflict.status, 400);
  assert.equal(uiConflict.body.ok, false);
  assert.equal(uiConflict.body.code, cliJson.refusal);
  assert.equal(uiConflict.body.message, cliJson.message);
  assert.equal(configOf(project), before);
});

test('repeating Save when the requested change is already in temrax.config.json returns 200 changed=false with delivery steps and no write', async (t) => {
  const project = makeProject(t, v11Config());
  const cfgPath = join(project.folder, 'temrax.config.json');
  const fp0 = fingerprintOf(configOf(project));

  const first = await handleAgentSaveAction(
    { kind: 'set', expect: fp0, timeoutMinutes: 35 },
    targetOf(project),
  );
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  if (!first.body.ok) return;
  assert.equal(first.body.changed, true);

  const written = configOf(project);
  const inode = statSync(cfgPath, { bigint: true }).ino;

  // Repeating the identical change with the old fingerprint succeeds as a no-op with delivery steps.
  const repeat = await handleAgentSaveAction(
    { kind: 'set', expect: fp0, timeoutMinutes: 35 },
    targetOf(project),
  );
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.ok, true);
  if (!repeat.body.ok) return;
  assert.equal(repeat.body.changed, false);
  assert.ok(repeat.body.deliverySteps.length > 0);
  assert.equal(configOf(project), written);
  assert.equal(statSync(cfgPath, { bigint: true }).ino, inode);

  // A different change with that same old fingerprint still refuses with 409 config_changed.
  const different = await handleAgentSaveAction(
    { kind: 'set', expect: fp0, timeoutMinutes: 45 },
    targetOf(project),
  );
  assert.equal(different.status, 409);
  assert.equal(different.body.ok, false);
  if (!different.body.ok) assert.equal(different.body.code, 'config_changed');
  assert.equal(configOf(project), written);
});
