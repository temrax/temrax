// `temrax agents set`: edits one or more cells of the whole agent matrix (`agents` and
// `router.assignments`) and/or Smart API Router settings (payment, limits, provider data releases).
// Verifies the written file is accepted and produces the expected matrix, refusals write nothing,
// and unrelated sections stay byte for byte.
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { providerDataOf } from '@temrax/router';
import { describeAgents } from '../src/agents/matrix.ts';
import { fingerprintOf } from '../src/agents/read.ts';
import { EXIT } from '../src/outcome.ts';
import { example, makeProject, READY, verifyOnly } from './support/agents-world.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project) => JSON.parse(textOf(project));

async function runSet(project: Project, ...options: string[]) {
  const answer = await project.run('agents', 'set', '--repository', project.folder, ...options);
  assert.equal(answer.exit, EXIT.passed, answer.text);
  return answer.text;
}

function wholeMatrixConfig() {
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
      assignments: [
        { role: 'qa-engineer', profiles: ['opus-max', 'carbon-high'] },
        { role: 'review', profiles: ['astra-high', 'opus-high', 'neon-xhigh'] },
        { role: 'image-checker', profiles: ['terra-max', 'helium-xhigh'] },
      ],
    },
    models: [
      {
        id: 'fable-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-fable-5-2',
        effort: 'high',
      },
      {
        id: 'opus-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'high',
      },
      {
        id: 'opus-max',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'max',
      },
      {
        id: 'sonnet-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-sonnet-5-6',
        effort: 'high',
      },
      {
        id: 'astra-high',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: 'astra-xhigh',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'xhigh',
      },
      {
        id: 'sol-medium',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.1-sol',
        effort: 'medium',
      },
      {
        id: 'terra-max',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.1-terra',
        effort: 'max',
      },
      {
        id: 'neon-high',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-neon',
        effort: 'high',
      },
      {
        id: 'neon-xhigh',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-neon',
        effort: 'xhigh',
      },
      {
        id: 'carbon-high',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-carbon',
        effort: 'high',
      },
      {
        id: 'helium-xhigh',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-helium',
        effort: 'xhigh',
      },
    ],
    agents: [
      { agent: 'architect', client: 'claude-code', profiles: ['fable-high'] },
      { agent: 'architect', client: 'codex', profiles: ['astra-xhigh'] },
      { agent: 'implementer', client: 'claude-code', profiles: ['opus-high'] },
      { agent: 'helper', client: 'claude-code', callerModel: true, profiles: ['sonnet-high'] },
    ],
    review: {
      required: [{ role: 'review', paths: 'repository' }],
      familyPolicy: [{ role: 'review', policy: 'other-family' }],
    },
    qa: { required: [{ role: 'qa-engineer', paths: 'repository' }] },
    security: {
      exclude: ['secrets/**'],
      providerData: [
        {
          provider: 'anthropic',
          operations: ['review', 'qa'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'openai',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: true,
        },
      ],
    },
  };
}

test('temrax agents set edits client and router cells atomically and preserves unrelated sections', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const beforeText = textOf(project);
  const fp = fingerprintOf(beforeText);

  await runSet(
    project,
    '--agent',
    'implementer',
    '--client',
    'antigravity',
    '--models',
    'gemini-4-neon:xhigh,gemini-4-carbon:high',
    '--agent',
    'helper',
    '--client',
    'codex',
    '--models',
    'caller,gpt-6.1-sol:medium',
    '--agent',
    'image-checker',
    '--models',
    'gpt-6.1-terra:max,google/gemini-helium:xhigh',
    '--expect',
    fp,
  );

  const afterText = textOf(project);
  assert.ok(afterText.includes('"exclude": [\n      "secrets/**"\n    ]'));
  const resolved = resolveConfig({ project: afterText });
  const matrix = describeAgents(resolved, READY);

  const implRow = matrix.matrix.find((row) => row.agent === 'implementer')!;
  assert.deepEqual(
    implRow.set.antigravity?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gemini-4-neon:xhigh', 'gemini-4-carbon:high'],
  );

  const helperRow = matrix.matrix.find((row) => row.agent === 'helper')!;
  assert.equal(helperRow.set.codex?.callerModel, true);
  assert.deepEqual(
    helperRow.set.codex?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gpt-6.1-sol:medium'],
  );

  const raw = fileOf(project);
  assert.ok(Array.isArray(raw.agents));
  assert.equal(raw.clientRoles, undefined);
});

test('temrax agents set updates Smart API Router payment, limits and provider data releases', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const fp = fingerprintOf(textOf(project));

  const out = await runSet(
    project,
    '--pay',
    'api',
    '--budget',
    '25.5',
    '--at-budget',
    'warn',
    '--timeout',
    '45',
    '--share',
    'google:review:base,candidate:no-attachments',
    '--share',
    'openai:none',
    '--expect',
    fp,
  );

  const afterText = textOf(project);
  assert.ok(afterText.includes('"exclude": [\n      "secrets/**"\n    ]'));
  const resolved = resolveConfig({ project: afterText });
  assert.equal(resolved.router.route, 'api-first');
  assert.equal(resolved.router.maxBudgetUsd, 25.5);
  assert.equal(resolved.router.budgetPolicy, 'warn');
  assert.equal(resolved.router.timeoutMs, 45 * 60_000);
  const releases = providerDataOf(resolved.security) ?? [];
  assert.ok(
    releases.some(
      (r) => r.provider === 'google' && r.operations.includes('review') && !r.attachments,
    ),
  );
  assert.ok(!releases.some((r) => r.provider === 'openai'));
  assert.match(out, /Google may receive project data/u);
  assert.match(out, /OpenAI no longer receives project data/u);
});

test('temrax agents set refuses stale fingerprint, invalid values and client/router conflicts without writing', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const before = textOf(project);

  const stale = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    '--pay',
    'api',
    '--expect',
    '000000000000',
  );
  assert.equal(stale.exit, EXIT.refused);
  assert.equal(JSON.parse(stale.text).refusal, 'config_changed');
  assert.equal(textOf(project), before);

  const routed = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    '--agent',
    'architect',
    '--models',
    'gpt-6.3-astra:high',
  );
  assert.equal(routed.exit, EXIT.refused);
  assert.equal(JSON.parse(routed.text).refusal, 'agent_routed');
  assert.equal(textOf(project), before);

  for (const bad of [
    ['--budget', '-5'],
    ['--timeout', '0'],
    ['--share', 'google:bogus:base'],
    ['--agent', 'UPPERCASE', '--models', 'gpt-6.3-astra:high'],
  ]) {
    const res = await project.run('agents', 'set', '--repository', project.folder, ...bad);
    assert.equal(res.exit, EXIT.refused, bad.join(' '));
    assert.equal(textOf(project), before);
  }
});

test('temrax agents set refuses symlinked config file and prints help cleanly', async (t) => {
  const project = makeProject(t, example());
  const help = await project.run('agents', 'set', '--help');
  assert.equal(help.exit, EXIT.passed);
  assert.match(help.text, /temrax agents set/u);

  if (process.platform === 'win32') return;
  const target = join(project.folder, 'other.json');
  const own = join(project.folder, 'temrax.config.json');
  writeFileSync(target, readFileSync(own, 'utf8'));
  unlinkSync(own);
  symlinkSync(target, own);
  const res = await project.run('agents', 'set', '--repository', project.folder, '--pay', 'api');
  assert.equal(res.exit, EXIT.refused);
  assert.equal(JSON.parse(res.text).refusal, 'config_refused');
});

test('temrax agents set upgrades verify-only config cleanly when adding a client agent', async (t) => {
  const project = makeProject(t, verifyOnly);
  await runSet(
    project,
    '--agent',
    'architect',
    '--client',
    'claude-code',
    '--models',
    'claude-fable-5-2:high',
  );
  const raw = fileOf(project);
  assert.equal(raw.schemaVersion, 10);
  assert.equal(raw.agents.length, 1);
  assert.equal(raw.agents[0].agent, 'architect');
  resolveConfig({ project: textOf(project) });
});
