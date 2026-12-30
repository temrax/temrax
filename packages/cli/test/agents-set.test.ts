// `temrax agents set`: edits one or more cells of the whole agent matrix (`agents` and
// `router.assignments`), Smart API Router settings (payment, limits, provider data releases,
// image checker), merge handover (`operation.merge`), and `observation.collectAfterDelivery`.
// Verifies the written file is accepted and produces the expected matrix, refusals write nothing,
// unrelated sections stay byte for byte, and no key values enter files or output.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { providerDataOf } from '@temrax/router';
import { agentsReport, agentsState } from '../src/agents.ts';
import { editJson } from '../src/agents/json-edit.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import { fingerprintOf } from '../src/agents/read.ts';
import { applyAgentEdits } from '../src/agents/set.ts';
import { applyTemplate, type ConfigFile } from '../src/agents/template.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { criterionLine } from '../src/procedure.ts';
import { example, makeProject, READY, runPrinted, verifyOnly } from './support/agents-world.ts';
import { gitPath, KEY_VALUE, makeHost } from './support/world.ts';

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
      familyPolicy: [
        { role: 'review', policy: 'other-family' },
        { role: 'image-checker', policy: 'any' },
      ],
      writtenBy: [
        { role: 'review', family: 'claude', profiles: ['astra-high'] },
        { role: 'review', family: 'gpt', profiles: ['neon-xhigh'] },
      ],
    },
    qa: { required: [{ role: 'qa-engineer', paths: 'repository' }] },
    observation: {
      measurementLine: true,
    },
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

test('an explicit share inherits the union of exclusions only for a new vendor', async (t) => {
  const file = wholeMatrixConfig();
  const exclude = [
    ['internal/**', 'shared/**'],
    ['shared/**', 'private/**'],
  ];
  const providerData = file.security.providerData.map((entry, i) => ({
    ...entry,
    exclude: exclude[i],
  }));
  const project = makeProject(t, { ...file, security: { ...file.security, providerData } });
  const text = await runSet(project, '--share', 'google:review:base,candidate:no-attachments');
  const saved = fileOf(project).security.providerData;
  assert.deepEqual(saved[2].exclude, ['internal/**', 'shared/**', 'private/**']);
  assert.deepEqual(saved.slice(0, 2), providerData);
  assert.match(text, /Google.*3 exclusion patterns/u);
  assert.ok(text.includes('without internal/**, shared/**, private/**'));

  const edited = await runSet(project, '--share', 'openai:review:base:no-attachments');
  assert.deepEqual(fileOf(project).security.providerData[1].exclude, ['shared/**', 'private/**']);
  assert.doesNotMatch(edited, /inherited/u);

  project.write(file);
  const plain = await runSet(project, '--share', 'google:review:base,candidate:no-attachments');
  assert.equal(fileOf(project).security.providerData[2].exclude, undefined);
  assert.doesNotMatch(plain, /inherited/u);
});

test('temrax agents set edits client and router cells atomically and preserves unrelated sections and writtenBy', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const beforeText = textOf(project);
  const fp = fingerprintOf(beforeText);

  await runSet(
    project,
    '--agent',
    'architect',
    '--client',
    'codex',
    '--models',
    'gpt-6.1-sol:medium',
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
  assert.ok(afterText.includes('"measurementLine": true'));
  const resolved = resolveConfig({ project: afterText });
  const matrix = describeAgents(resolved, READY);

  const archRow = matrix.matrix.find((row) => row.agent === 'architect')!;
  assert.deepEqual(
    archRow.set['claude-code']?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['claude-fable-5-2:high'],
  );
  assert.deepEqual(
    archRow.set.codex?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gpt-6.1-sol:medium'],
  );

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
  assert.equal(raw.review.writtenBy.length, 2);
  const diff = execFileSync(gitPath(), ['-C', project.folder, 'diff', '--', 'temrax.config.json'], {
    encoding: 'utf8',
  });
  // Editing architect@codex leaves architect@claude-code untouched in git diff.
  assert.ok(!diff.includes('-      "agent": "architect",\n-      "client": "claude-code"'));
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

test('temrax agents set toggles operation.merge on v10/v11 and refuses team mode without writing', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const fp = fingerprintOf(textOf(project));

  const outOwner = await runSet(project, '--merge', 'owner', '--expect', fp);
  const rawOwner = fileOf(project);
  assert.equal(rawOwner.schemaVersion, 11);
  assert.equal(rawOwner.operation.mode, 'single-user');
  assert.equal(rawOwner.operation.merge, 'owner');
  assert.match(outOwner, /Merges are reserved for the owner/u);
  const resolvedOwner = resolveConfig({ project: textOf(project) });
  assert.equal(resolvedOwner.schemaVersion, 11);

  const fp2 = fingerprintOf(textOf(project));
  const outDefault = await runSet(project, '--merge', 'default', '--expect', fp2);
  const rawDefault = fileOf(project);
  assert.equal(rawDefault.schemaVersion, 11);
  assert.equal(rawDefault.operation.merge, 'default');
  assert.match(outDefault, /Check: Temrax may merge verified changes directly again/u);
  resolveConfig({ project: textOf(project) });

  // Refusal in team mode writes nothing.
  const teamProject = makeProject(t, {
    schemaVersion: 10,
    operation: { mode: 'team' },
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: {
      approvers: ['owner'],
      gate: { effectLevel: 'required' },
      verdict: { effectLevel: 'required' },
    },
    delivery: {
      stages: [
        {
          component: 'queue-gate',
          stage: 'required',
          date: '2026-12-30',
          evidence: 'ci',
          decision: 'owner',
        },
      ],
    },
  });
  const beforeTeam = textOf(teamProject);
  const teamRes = await teamProject.run(
    'agents',
    'set',
    '--repository',
    teamProject.folder,
    '--merge',
    'owner',
  );
  assert.equal(teamRes.exit, EXIT.refused);
  assert.equal(JSON.parse(teamRes.text).refusal, 'agents_unsupported');
  assert.equal(textOf(teamProject), beforeTeam);
});

test('temrax agents set toggles observation.collectAfterDelivery on v7 and v11 without downgrading schema', async (t) => {
  const v7 = makeProject(t, verifyOnly);
  const outOff = await runSet(v7, '--collect-after-delivery', 'off');
  const rawOff = fileOf(v7);
  assert.equal(rawOff.schemaVersion, 10);
  assert.equal(rawOff.observation.collectAfterDelivery, false);
  assert.match(outOff, /Background observation collection after GitHub delivery turns off/u);
  resolveConfig({ project: textOf(v7) });

  const v11 = makeProject(t, {
    ...wholeMatrixConfig(),
    schemaVersion: 11,
    operation: { mode: 'single-user', merge: 'owner' },
  });
  await runSet(v11, '--collect-after-delivery', 'off');
  assert.equal(fileOf(v11).schemaVersion, 11);
  assert.equal(fileOf(v11).observation.collectAfterDelivery, false);
  assert.equal(fileOf(v11).observation.measurementLine, true);
  assert.equal(fileOf(v11).operation.merge, 'owner');

  const outOn = await runSet(v11, '--collect-after-delivery', 'on');
  assert.equal(fileOf(v11).observation.collectAfterDelivery, true);
  assert.match(outOn, /Background observation collection after GitHub delivery turns on/u);
  resolveConfig({ project: textOf(v11) });
});

test('temrax agents set manages --image on/off/model and refuses non-OpenAI or duplicate image edits', async (t) => {
  const project = makeProject(t, verifyOnly);
  const outOn = await runSet(project, '--image', 'on');
  assert.match(outOn, /The image checker turns on/u);
  assert.match(outOn, /OpenAI may receive project data: review, base, with attachments/u);
  let resolved = resolveConfig({ project: textOf(project) });
  assert.ok(resolved.router.assignments.some((a) => a.role === 'image-checker'));
  assert.ok(
    providerDataOf(resolved.security)?.some(
      (r) => r.provider === 'openai' && r.operations.includes('review') && r.attachments,
    ),
  );

  await runSet(project, '--image', 'gpt-6.1-sol:high');
  resolved = resolveConfig({ project: textOf(project) });
  const imgProfileId = resolved.router.assignments.find((a) => a.role === 'image-checker')!
    .profiles[0];
  assert.equal(resolved.models.find((m) => m.id === imgProfileId)?.model, 'gpt-6.1-sol');

  const beforeBad = textOf(project);
  const badProvider = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    '--image',
    'claude-opus-5-6:high',
  );
  assert.equal(badProvider.exit, EXIT.refused);
  assert.equal(JSON.parse(badProvider.text).refusal, 'invalid_option');
  assert.equal(textOf(project), beforeBad);

  const dupImg = await project.run(
    'agents',
    'set',
    '--repository',
    project.folder,
    '--image',
    'on',
    '--agent',
    'image-checker',
    '--models',
    'gpt-6.1-terra:max',
  );
  assert.equal(dupImg.exit, EXIT.refused);
  assert.equal(textOf(project), beforeBad);

  const outOff = await runSet(project, '--image', 'off');
  assert.match(outOff, /The image checker turns off/u);
  resolved = resolveConfig({ project: textOf(project) });
  assert.ok(!resolved.router.assignments.some((a) => a.role === 'image-checker'));
});

test('temrax agents set removes a review role cleanly even when review.writtenBy references it', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const out = await runSet(project, '--agent', 'review', '--remove');
  const raw = fileOf(project);
  assert.equal(raw.review?.writtenBy, undefined);
  assert.equal(raw.review?.required, undefined);
  assert.match(out, /Review turns off for agent review/u);
  resolveConfig({ project: textOf(project) });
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
    ['--merge', 'manual'],
    ['--collect-after-delivery', 'maybe'],
    ['--agent', 'UPPERCASE', '--models', 'gpt-6.3-astra:high'],
  ]) {
    const res = await project.run('agents', 'set', '--repository', project.folder, ...bad);
    assert.equal(res.exit, EXIT.refused, bad.join(' '));
    assert.equal(textOf(project), before);
  }
});

test('temrax agents set executes combined page command atomically and never leaks API key values', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const secretValue = KEY_VALUE;
  const hostWithKey = {
    ...project.host,
    environment: { ...project.host.environment, TEMRAX_OPENAI_API_KEY: secretValue },
  };
  const fp = fingerprintOf(textOf(project));
  const { report, main, folder } = await agentsState(project.folder, gitPath(), hostWithKey, [
    'TEMRAX_ANTHROPIC_API_KEY',
    'TEMRAX_GOOGLE_API_KEY',
    'TEMRAX_OPENAI_API_KEY',
  ]);
  assert.equal(main.state, 'read');
  assert.equal(folder.state, 'read');
  assert.equal(report.computer.keys['TEMRAX_OPENAI_API_KEY'], 'set');
  assert.ok(!JSON.stringify(report).includes(secretValue));

  const out = await runSet(
    project,
    '--agent',
    'implementer',
    '--client',
    'codex',
    '--models',
    'gpt-6.3-astra:xhigh',
    '--pay',
    'api',
    '--budget',
    '15',
    '--at-budget',
    'warn',
    '--timeout',
    '40',
    '--merge',
    'owner',
    '--collect-after-delivery',
    'off',
    '--expect',
    fp,
  );
  assert.ok(!out.includes(secretValue));
  assert.ok(!textOf(project).includes(secretValue));
  const raw = fileOf(project);
  assert.equal(raw.schemaVersion, 11);
  assert.equal(raw.operation.merge, 'owner');
  assert.equal(raw.observation.collectAfterDelivery, false);
  assert.equal(raw.router.route, 'api-first');
  assert.equal(raw.router.maxBudgetUsd, 15);
  assert.equal(raw.router.budgetPolicy, 'warn');
  assert.equal(raw.router.timeoutMs, 40 * 60_000);
  resolveConfig({ project: textOf(project) });
});

test('temrax agents set refuses symlinked config file and prints help cleanly', async (t) => {
  const project = makeProject(t, example());
  const help = await project.run('agents', 'set', '--help');
  assert.equal(help.exit, EXIT.passed);
  assert.match(help.text, /temrax agents set/u);
  assert.match(help.text, /--merge default\|owner/u);
  assert.match(help.text, /--collect-after-delivery on\|off/u);
  assert.match(help.text, /--image on\|off\|<model>:<effort>/u);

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

test('temrax agents set matches agents apply criteria commit lines across base and branch states', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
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
  const directReport = await agentsReport(project.folder, gitPath(), project.host);
  assert.equal(directReport.command, 'agents');

  // 1. Base without criteria in AGENTS.md omits Criterion none.
  const withoutCriteria = await runSet(project, '--timeout', '35');
  assert.match(withoutCriteria, /git commit -m "Set who reviews changes" temrax\.config\.json/u);
  assert.doesNotMatch(withoutCriteria, /Criterion none/u);

  // 2. Clean branch whose base AGENTS.md names criteria prints Criterion none.
  runGit('checkout', '--', 'temrax.config.json');
  writeFileSync(join(project.folder, 'AGENTS.md'), `Use \`${criterionLine}\` here.\n`);
  runGit('add', 'AGENTS.md');
  runGit('commit', '--quiet', '-m', 'add criteria instructions');
  runGit('push', '--quiet', 'origin', 'trunk');
  const withCriteria = await runSet(project, '--timeout', '35');
  assert.match(
    withCriteria,
    /git commit -m "Set who reviews changes" -m "Criterion none: only Temrax settings" temrax\.config\.json/u,
  );

  // 3. Feature branch with unmerged product work ahead of base omits Criterion none.
  runGit('checkout', '--', 'temrax.config.json');
  runGit('switch', '-c', 'feature/product-work');
  writeFileSync(join(project.folder, 'app.js'), 'export const value = 1;\n');
  runGit('add', 'app.js');
  runGit('commit', '--quiet', '-m', 'Add product change');
  const onFeature = await runSet(project, '--timeout', '35');
  assert.match(onFeature, /git commit -m "Set who reviews changes" temrax\.config\.json/u);
  assert.doesNotMatch(onFeature, /Criterion none/u);
});

test('temrax agents set preserves unrelated explicit empty lists and single-line compact formatting on v10 and v11', async (t) => {
  const emptyListCases: readonly {
    readonly name: string;
    readonly patch: Record<string, unknown>;
  }[] = [
    { name: 'models:[]', patch: { models: [] } },
    { name: 'qa.required:[]', patch: { qa: { required: [] } } },
    { name: 'review.writtenBy:[]', patch: { review: { writtenBy: [] } } },
    { name: 'work.roles:[]', patch: { work: { roles: [] } } },
    { name: 'agents:[]', patch: { agents: [] } },
    { name: 'security.providerData:[]', patch: { security: { providerData: [] } } },
    { name: 'router.assignments:[]', patch: { router: { maxBudgetUsd: 10, assignments: [] } } },
  ];

  for (const schemaVersion of [10, 11] as const) {
    for (const item of emptyListCases) {
      const doc: Record<string, unknown> = {
        schemaVersion,
        operation:
          schemaVersion === 11 ? { mode: 'single-user', merge: 'owner' } : { mode: 'single-user' },
        router: { maxBudgetUsd: 10 },
        ...item.patch,
      };
      const before = `${JSON.stringify(doc, null, 2)}\n`;
      const config = resolveConfig({ project: before });
      const next = applyAgentEdits(JSON.parse(before), config, [], { budget: 12, shares: [] });
      const after = editJson(before, { ...next }, { keepOneLine: true });
      assert.equal(
        after,
        before.replace('"maxBudgetUsd": 10', '"maxBudgetUsd": 12'),
        `v${schemaVersion} ${item.name} pretty`,
      );
      resolveConfig({ project: after });

      // Single-line compact config keeps compact formatting and edits only the changed value.
      const compact = `${JSON.stringify(doc)}\n`;
      const afterCompact = editJson(compact, { ...next }, { keepOneLine: true });
      assert.equal(
        afterCompact,
        compact.replace('"maxBudgetUsd":10', '"maxBudgetUsd":12'),
        `v${schemaVersion} ${item.name} compact`,
      );
      resolveConfig({ project: afterCompact });
    }
  }

  // End-to-end CLI check on a single-line compact v10 file with an explicit empty list.
  const compactProject = makeProject(t, verifyOnly);
  const compactText =
    '{"schemaVersion":10,"router":{"maxBudgetUsd":10,"assignments":[]},"qa":{"required":[]},"models":[]}\n';
  writeFileSync(join(compactProject.folder, 'temrax.config.json'), compactText, 'utf8');
  await runSet(compactProject, '--budget', '12');
  assert.equal(
    textOf(compactProject),
    '{"schemaVersion":10,"router":{"maxBudgetUsd":12,"assignments":[]},"qa":{"required":[]},"models":[]}\n',
  );
});

test('agent write refusals append Nothing was written once, name --help on unknown options, and give next steps when stuck', async (t) => {
  const project = makeProject(t, verifyOnly);

  // Unknown option on set names --help + Nothing was written once.
  const unknownSet = await project.run('agents', 'set', '--bogus', '--repository', project.folder);
  assert.equal(unknownSet.exit, EXIT.refused);
  const unknownSetMsg = (JSON.parse(unknownSet.text) as { message: string }).message;
  assert.match(unknownSetMsg, /temrax agents set --help/u);
  assert.equal(unknownSetMsg.match(/Nothing was written\./gu)?.length, 1);

  // Positional arg on set names --help + Nothing was written once.
  const posSet = await project.run('agents', 'set', 'extra', '--repository', project.folder);
  assert.equal(posSet.exit, EXIT.refused);
  const posSetMsg = (JSON.parse(posSet.text) as { message: string }).message;
  assert.match(posSetMsg, /temrax agents set --help/u);
  assert.equal(posSetMsg.match(/Nothing was written\./gu)?.length, 1);

  // Refusal that already says Nothing was written is not doubled.
  const stale = await project.run(
    'agents',
    'set',
    '--budget',
    '12',
    '--expect',
    '000000000000',
    '--repository',
    project.folder,
  );
  assert.equal(stale.exit, EXIT.refused);
  const staleMsg = (JSON.parse(stale.text) as { message: string }).message;
  assert.equal(staleMsg.match(/Nothing was written\./gu)?.length, 1);

  // agents apply refusal also gets Nothing was written once + --help on unknown option.
  const unknownApply = await project.run(
    'agents',
    'apply',
    '--bogus',
    '--repository',
    project.folder,
  );
  assert.equal(unknownApply.exit, EXIT.refused);
  const unknownApplyMsg = (JSON.parse(unknownApply.text) as { message: string }).message;
  assert.match(unknownApplyMsg, /temrax agents apply --help/u);
  assert.equal(unknownApplyMsg.match(/Nothing was written\./gu)?.length, 1);

  // Stuck-user refusals include a concrete next step.
  writeFileSync(join(project.folder, 'temrax.config.json'), Buffer.from([0xff, 0xfe, 0x00]));
  const badUtf8 = await project.run(
    'agents',
    'set',
    '--budget',
    '12',
    '--repository',
    project.folder,
  );
  assert.equal(badUtf8.exit, EXIT.refused);
  const badUtf8Msg = (JSON.parse(badUtf8.text) as { message: string }).message;
  assert.match(badUtf8Msg, /Save the file as UTF-8/u);
  assert.equal(badUtf8Msg.match(/Nothing was written\./gu)?.length, 1);

  writeFileSync(
    join(project.folder, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 6,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  );
  const oldSchema = await project.run(
    'agents',
    'set',
    '--budget',
    '12',
    '--repository',
    project.folder,
  );
  assert.equal(oldSchema.exit, EXIT.refused);
  const oldSchemaMsg = (JSON.parse(oldSchema.text) as { message: string }).message;
  assert.match(oldSchemaMsg, /Run temrax init on an untouched setup, or update schemaVersion/u);
  assert.equal(oldSchemaMsg.match(/Nothing was written\./gu)?.length, 1);
});

test('agents set accepts comma and whitespace lists identically and refuses names with spaces inside', async (t) => {
  const comma = makeProject(t, wholeMatrixConfig());
  const space = makeProject(t, wholeMatrixConfig());

  await runSet(
    comma,
    '--agent',
    'co-author-protective',
    '--client',
    'claude-code',
    '--models',
    'caller,claude-sonnet-5-6:high,claude-haiku-5-5:low',
    '--share',
    'openai:review,qa:base,candidate:no-attachments',
  );
  await runSet(
    space,
    '--agent',
    'co-author-protective',
    '--client',
    'claude-code',
    '--models',
    'caller claude-sonnet-5-6:high claude-haiku-5-5:low',
    '--share',
    'openai:review qa:base candidate:no-attachments',
  );
  assert.equal(textOf(space), textOf(comma));
  resolveConfig({ project: textOf(space) });

  const unchanged = textOf(space);
  const refusals: readonly (readonly [readonly string[], RegExp])[] = [
    [
      ['--agent', 'architect', '--client', 'claude-code', '--models', 'claude opus:high'],
      /<model>:<effort>/u,
    ],
    [
      [
        '--agent',
        'architect',
        '--client',
        'claude-code',
        '--models',
        'claude opus:high',
        '--unchecked',
      ],
      /<model>:<effort>/u,
    ],
    [
      ['--agent', 'architect', '--client', 'claude-code', '--models', 'openai/my model:high'],
      /<model>:<effort>/u,
    ],
    [
      ['--agent', 'architect', '--client', 'claude-code', '--models', 'claude-sonnet-5-6 :high'],
      /<model>:<effort>/u,
    ],
    [
      [
        '--agent',
        'architect',
        '--client',
        'claude-code',
        '--models',
        'claude-sonnet-5-6:high,,claude-haiku-5-5:low',
      ],
      /comma-separated/u,
    ],
    [
      ['--agent', 'architect', '--client', 'claude-code', '--models', 'caller caller'],
      /caller at most once/u,
    ],
    [['--image', 'openai/my model:high'], /<model>:<effort>/u],
    [['--share', 'openai:review:bad side:no-attachments'], /sides from/u],
    [['--share', 'openai:review,,qa:base:no-attachments'], /operations from/u],
  ];
  for (const [args, pattern] of refusals) {
    const answer = await space.run('agents', 'set', '--repository', space.folder, ...args);
    assert.equal(answer.exit, EXIT.refused, args.join(' '));
    const parsed = JSON.parse(answer.text);
    assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
    assert.match(parsed.message, pattern, args.join(' '));
    assert.equal(textOf(space), unchanged, args.join(' '));
  }
});

test('agents set first-setup commit matches init changed across Node, Rust, and unittest while skipping ignored, staged, and foreign files', async (t) => {
  // 1. Node project: real `temrax init` writes `.gitignore`, and `agents set` includes the exact `init.changed` list.
  {
    const nodeProject = makeProject(t, verifyOnly);
    const { folder } = nodeProject;
    const git = (...args: string[]) =>
      execFileSync(
        gitPath(),
        [
          '-C',
          folder,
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
    rmSync(join(folder, 'temrax.config.json'));
    writeFileSync(
      join(folder, 'package.json'),
      JSON.stringify({ name: 'toy-node', scripts: { test: 'node --test' } }, null, 2) + '\n',
    );
    git('add', '--all');
    git('commit', '--quiet', '-m', 'node project without Temrax');
    git('push', '--quiet', 'origin', 'trunk');

    const init = await nodeProject.run('init', '--repository', folder);
    assert.equal(init.exit, EXIT.passed, init.text);
    const initChanged = (JSON.parse(init.text) as { changed: string[] }).changed.toSorted();
    assert.ok(initChanged.includes('.gitignore'), init.text);

    const out = await runSet(
      nodeProject,
      '--agent',
      'architect',
      '--client',
      'codex',
      '--models',
      'gpt-6.1-sol:high',
    );
    const match = /\n {2}git add (.*)\n {2}git commit -m "Set up Temrax" (.*)\n {2}git push/u.exec(
      out,
    );
    assert.ok(match, out);
    assert.equal(match[2], match[1]);
    assert.deepEqual(match[1]!.split(' ').toSorted(), initChanged);
  }

  // 2. Rust nextest project: `agents set` includes `.config/nextest.toml` just like `agents apply`.
  {
    const rustProject = makeProject(t, verifyOnly);
    const { folder } = rustProject;
    const git = (...args: string[]) =>
      execFileSync(
        gitPath(),
        [
          '-C',
          folder,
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
    mkdirSync(join(folder, '.config'));
    writeFileSync(join(folder, '.config/nextest.toml'), '[profile.ci.junit]\npath = "junit.xml"\n');
    const file = JSON.parse(textOf(rustProject));
    file.schemaVersion = 10;
    file.evidence.stack = {
      adapter: 'commands',
      commands: [
        {
          name: 'rust',
          cwd: '.',
          tool: 'cargo',
          format: 'junit',
          args: ['nextest', 'run', '--profile', 'temrax'],
          reports: [{ files: 'r.xml' }],
        },
      ],
    };
    git('rm', '--quiet', '--cached', 'temrax.config.json');
    git('commit', '--quiet', '-m', 'without');
    git('push', '--quiet', 'origin', 'trunk');
    rustProject.write(file);

    const out = await runSet(
      rustProject,
      '--agent',
      'architect',
      '--client',
      'codex',
      '--models',
      'gpt-6.1-sol:high',
    );
    assert.match(out, /\n {2}git add temrax\.config\.json .*\.config\/nextest\.toml\n/u);
  }

  // 3. Python unittest project: exact `init.changed` minus ignored, foreign skills & already-staged
  //    files stay out, printed commands run verbatim, clean clone `init` matches and tests pass.
  const project = makeProject(t, verifyOnly);
  const { folder, root } = project;
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      [
        '-C',
        folder,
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
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'e@example.invalid');
  git('config', 'commit.gpgsign', 'false');

  rmSync(join(folder, 'temrax.config.json'));
  writeFileSync(join(folder, 'pyproject.toml'), '[project]\nname = "toy"\nversion = "1.0.0"\n');
  writeFileSync(join(folder, 'uv.lock'), 'version = 1\n');
  writeFileSync(
    join(folder, 'test_sum.py'),
    'import unittest\nclass Sum(unittest.TestCase):\n    def test_sum(self): self.assertEqual(1 + 1, 2)\n',
  );
  writeFileSync(join(folder, 'Makefile'), 'test:\n\tpython -m unittest\n');
  git('add', '--all');
  git('commit', '--quiet', '-m', 'unittest project without Temrax');
  git('push', '--quiet', 'origin', 'trunk');

  const init = await project.run('init', '--repository', folder);
  assert.equal(init.exit, EXIT.passed, init.text);
  const initChanged = (JSON.parse(init.text) as { changed: string[] }).changed.toSorted();
  assert.ok(initChanged.includes('.config/temrax-unittest.py'), init.text);

  // Add foreign skills (beside and inside Temrax's skill folders), an already-staged foreign file,
  // and ignore `.claude/settings.json`.
  const foreignSkills = [
    '.claude/skills/my-custom/SKILL.md',
    '.agents/skills/my-custom/SKILL.md',
    '.agents/skills/temrax-spec/draft.txt',
  ];
  for (const rel of foreignSkills) {
    mkdirSync(join(folder, rel, '..'), { recursive: true });
    writeFileSync(join(folder, rel), 'Foreign skill note.\n');
  }
  writeFileSync(join(folder, 'staged-extra.txt'), 'Not part of setup.\n');
  git('add', 'staged-extra.txt');
  writeFileSync(join(folder, '.git/info/exclude'), '.claude/settings.json\n');

  const out = await runSet(
    project,
    '--agent',
    'architect',
    '--client',
    'codex',
    '--models',
    'gpt-6.1-sol:high',
  );
  assert.match(
    out,
    /Git ignores \.claude\/settings\.json, so the commands below leave that out\./u,
  );
  const match =
    /\n {2}(git add (.*))\n {2}(git commit -m "Set up Temrax" (.*))\n {2}git push/u.exec(out);
  assert.ok(match, out);
  const [, addLine, addedFiles, commitLine, committedFiles] = match;
  assert.equal(committedFiles, addedFiles);
  const listed = addedFiles!.split(' ').toSorted();
  assert.deepEqual(
    listed,
    initChanged.filter((name) => name !== '.claude/settings.json'),
  );
  assert.ok(!listed.includes('.claude/skills'), addedFiles);
  assert.ok(!listed.includes('.agents/skills'), addedFiles);
  assert.ok(!listed.includes('staged-extra.txt'), addedFiles);
  for (const rel of foreignSkills) assert.ok(!listed.includes(rel), `${rel} in ${addedFiles}`);

  // Run the printed commands verbatim and confirm staged & foreign files stay out of the commit.
  runPrinted(folder, addLine!);
  runPrinted(folder, commitLine!, 'cmd');
  const inCommit = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n').toSorted();
  assert.deepEqual(inCommit, listed);
  const status = git('status', '--porcelain', '--untracked-files=all');
  assert.ok(status.includes('A  staged-extra.txt'), status);
  for (const rel of foreignSkills) assert.ok(status.includes(`?? ${rel}`), status);

  // Clean clone of the setup commit has the unittest helper, `temrax init` reports no changes
  // for committed files, and the unittest helper runs cleanly.
  const cleanClone = join(root, 'clean-clone');
  execFileSync(gitPath(), ['clone', '--quiet', folder, cleanClone], { stdio: 'pipe' });
  assert.ok(existsSync(join(cleanClone, '.config/temrax-unittest.py')));
  const clonedConfig = JSON.parse(readFileSync(join(cleanClone, 'temrax.config.json'), 'utf8'));
  const unittestCmd = clonedConfig.evidence.stack.commands.find((entry: { args: string[] }) =>
    entry.args.includes('.config/temrax-unittest.py'),
  );
  assert.ok(unittestCmd, JSON.stringify(clonedConfig.evidence));
  const cleanReinit = await project.run('init', '--repository', cleanClone);
  assert.equal(cleanReinit.exit, EXIT.passed, cleanReinit.text);
  // Only `.claude/settings.json` was intentionally ignored above; every committed setup file is clean.
  assert.deepEqual(
    (JSON.parse(cleanReinit.text) as { changed: string[] }).changed,
    ['.claude/settings.json'],
    cleanReinit.text,
  );
  const python = ['python3', 'python'].find(
    (name) => spawnSync(name, ['--version'], { windowsHide: true }).status === 0,
  );
  if (python) {
    const scriptAt = unittestCmd.args.indexOf('.config/temrax-unittest.py');
    const reportFile = join(root, 'clean-unittest.xml');
    const args = unittestCmd.args
      .slice(scriptAt)
      .map((arg: string) => arg.replace('{reports}/unittest.xml', reportFile));
    const ran = spawnSync(python, ['-B', ...args], {
      cwd: cleanClone,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(ran.status, 0, ran.stderr);
    const reportXml = readFileSync(reportFile, 'utf8');
    assert.match(reportXml, /test_sum/u);
    assert.match(reportXml, /failures="0"[^>]*errors="0"/u);
  }
});

test('new project guidance distinguishes unborn HEAD, unpushed local commits, and unreadable clones', async (t) => {
  const extractCommands = (text: string): string[] => {
    const lines = text.split('\n');
    const start = lines.findIndex((line) => line.startsWith('Not in effect yet. '));
    assert.notEqual(start, -1, text);
    const commands: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith('  ')) break;
      commands.push(line.slice(2));
    }
    return commands;
  };
  const gitExec = (...args: string[]) =>
    execFileSync(gitPath(), args, { encoding: 'utf8', stdio: 'pipe' });

  // Situation 1: brand-new repository with no commit yet and an empty remote.
  {
    const world = makeHost(t, ['openai']);
    const emptyOrigin = join(world.root, 'empty-origin-1.git');
    const fresh = join(world.root, 'fresh-project');
    gitExec('init', '--quiet', '--bare', '--initial-branch', 'main', emptyOrigin);
    gitExec('init', '--quiet', '--initial-branch', 'main', fresh);
    gitExec('-C', fresh, 'config', 'user.name', 'Example');
    gitExec('-C', fresh, 'config', 'user.email', 'e@example.invalid');
    gitExec('-C', fresh, 'config', 'commit.gpgsign', 'false');
    gitExec('-C', fresh, 'remote', 'add', 'origin', emptyOrigin);
    writeFileSync(join(fresh, 'package.json'), '{"name":"toy"}\n');

    const runFresh = async (...argv: string[]) => {
      const exit = await run(argv, world.host);
      return { exit, text: world.lines.at(-1)! };
    };
    assert.equal((await runFresh('init', '--repository', fresh)).exit, EXIT.passed);

    const applyOut = await runFresh(
      'agents',
      'apply',
      '--repository',
      fresh,
      '--setup',
      'review',
      '--writers',
      'claude',
    );
    assert.equal(applyOut.exit, EXIT.passed, applyOut.text);
    const expectedUnbornWithOrigin =
      /Not in effect yet\. This repository has no commits yet\. Add your project files, review "git status", make the first commit, push the main branch with "git push -u origin main" and run "git remote set-head origin --auto"\./u;
    assert.match(applyOut.text, expectedUnbornWithOrigin);
    assert.doesNotMatch(applyOut.text, /git remote set-head origin main/u);

    const setOut = await runFresh(
      'agents',
      'set',
      '--repository',
      fresh,
      '--agent',
      'architect',
      '--client',
      'codex',
      '--models',
      'gpt-6.1-sol:high',
    );
    assert.equal(setOut.exit, EXIT.passed, setOut.text);
    assert.match(setOut.text, expectedUnbornWithOrigin);
    assert.doesNotMatch(setOut.text, /git remote set-head origin main/u);

    // Follow the printed no_commits sequence; afterwards `temrax agents` shows setup in effect on origin/main.
    gitExec('-C', fresh, 'add', '.');
    gitExec('-C', fresh, 'commit', '--quiet', '-m', 'Initial project and Temrax setup');
    runPrinted(fresh, 'git push -u origin main', 'cmd');
    runPrinted(fresh, 'git remote set-head origin --auto', 'cmd');
    const shown = await runFresh('agents', '--repository', fresh);
    assert.equal(shown.exit, EXIT.passed, shown.text);
    assert.match(shown.text, /In effect on origin\/main /u);
    assert.match(shown.text, /In the working folder \([0-9a-f]{12}\): the same\./u);
  }

  // Situation 2: local commits exist on main, but nothing has been pushed to origin yet.
  {
    const world = makeHost(t, ['openai']);
    const emptyOrigin = join(world.root, 'empty-origin-2.git');
    const unpushed = join(world.root, 'unpushed-project');
    gitExec('init', '--quiet', '--bare', emptyOrigin);
    gitExec('init', '--quiet', '--initial-branch', 'main', unpushed);
    gitExec('-C', unpushed, 'config', 'user.name', 'Example');
    gitExec('-C', unpushed, 'config', 'user.email', 'e@example.invalid');
    gitExec('-C', unpushed, 'config', 'commit.gpgsign', 'false');
    gitExec('-C', unpushed, 'remote', 'add', 'origin', emptyOrigin);
    writeFileSync(join(unpushed, 'package.json'), '{"name":"toy"}\n');
    gitExec('-C', unpushed, 'add', 'package.json');
    gitExec('-C', unpushed, 'commit', '--quiet', '-m', 'initial app commit');

    const runUnpushed = async (...argv: string[]) => {
      const exit = await run(argv, world.host);
      return { exit, text: world.lines.at(-1)! };
    };
    assert.equal((await runUnpushed('init', '--repository', unpushed)).exit, EXIT.passed);

    const applyOut = await runUnpushed(
      'agents',
      'apply',
      '--repository',
      unpushed,
      '--setup',
      'review',
      '--writers',
      'claude',
    );
    assert.equal(applyOut.exit, EXIT.passed, applyOut.text);
    const applyCmds = extractCommands(applyOut.text);
    assert.equal(applyCmds.length, 5, applyOut.text);
    assert.equal(applyCmds[0], 'git push -u origin main');
    assert.equal(applyCmds[1], 'git remote set-head origin main');
    assert.match(applyCmds[2]!, /^git add /u);
    assert.match(applyCmds[3]!, /^git commit -m "Set up Temrax" /u);
    assert.equal(applyCmds[4], 'git push');

    const setOut = await runUnpushed(
      'agents',
      'set',
      '--repository',
      unpushed,
      '--agent',
      'architect',
      '--client',
      'codex',
      '--models',
      'gpt-6.1-sol:high',
    );
    assert.equal(setOut.exit, EXIT.passed, setOut.text);
    const setCmds = extractCommands(setOut.text);
    assert.equal(setCmds.length, 5, setOut.text);
    assert.equal(setCmds[0], 'git push -u origin main');
    assert.equal(setCmds[1], 'git remote set-head origin main');
    assert.equal(setCmds[4], 'git push');

    // Execute every printed step verbatim; afterwards `temrax agents` shows setup in effect on origin/main.
    for (const line of setCmds) runPrinted(unpushed, line, 'cmd');
    const shown = await runUnpushed('agents', '--repository', unpushed);
    assert.equal(shown.exit, EXIT.passed, shown.text);
    assert.match(shown.text, /In effect on origin\/main /u);
    assert.match(shown.text, /In the working folder \([0-9a-f]{12}\): the same\./u);
  }

  // Situation 2b: setup committed locally, STILL nothing pushed to origin, then another edit (--budget 17).
  {
    const { root, host, lines } = makeHost(t);
    const bare = join(root, 'origin-committed-unpushed.git');
    const repo = join(root, 'committed-unpushed');
    mkdirSync(bare, { recursive: true });
    mkdirSync(repo, { recursive: true });
    execFileSync(gitPath(), ['init', '--quiet', '--bare', '--initial-branch=main'], { cwd: bare });
    execFileSync(gitPath(), ['init', '--quiet', '--initial-branch=main'], { cwd: repo });
    execFileSync(gitPath(), ['config', 'user.name', 'Test User'], { cwd: repo });
    execFileSync(gitPath(), ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    execFileSync(gitPath(), ['remote', 'add', 'origin', bare], { cwd: repo });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'committed-unpushed', scripts: { test: 'node --test' } }),
    );
    execFileSync(gitPath(), ['add', 'package.json'], { cwd: repo });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Initial commit'], { cwd: repo });
    const runRepo = async (...args: string[]) => {
      const start = lines.length;
      const exit = await run(args, host);
      return { exit, text: lines.slice(start).join('\n') };
    };
    assert.equal((await runRepo('init', '--repository', repo)).exit, EXIT.passed);
    assert.equal(
      (await runRepo('agents', 'set', '--repository', repo, '--budget', '16')).exit,
      EXIT.passed,
    );
    // Commit setup locally without pushing to origin yet.
    execFileSync(gitPath(), ['add', '--all'], { cwd: repo });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Set up Temrax'], { cwd: repo });
    const second = await runRepo('agents', 'set', '--repository', repo, '--budget', '17');
    assert.equal(second.exit, EXIT.passed, second.text);
    assert.doesNotMatch(second.text, /fetch the default branch first/u);
    assert.doesNotMatch(second.text, /commit the whole file/u);
    const cmds = extractCommands(second.text);
    assert.equal(cmds[0], 'git push -u origin main');
    assert.equal(cmds[1], 'git remote set-head origin main');
    assert.equal(cmds[2], 'git add temrax.config.json');
    assert.equal(cmds[4], 'git push');
    for (const line of cmds) runPrinted(repo, line, 'cmd');
    const shown = await runRepo('agents', '--repository', repo);
    assert.equal(shown.exit, EXIT.passed, shown.text);
    assert.match(shown.text, /In effect on origin\/main /u);
    assert.match(shown.text, /In the working folder \([0-9a-f]{12}\): the same\./u);
  }

  // Situation 2c: setup committed locally with empty origin, another version of temrax.config.json staged
  // (with and without further hand edits) warns that the commands commit the whole file.
  {
    const { root, host, lines } = makeHost(t);
    const bare = join(root, 'origin-committed-staged.git');
    const repo = join(root, 'committed-unpushed-staged');
    mkdirSync(bare, { recursive: true });
    mkdirSync(repo, { recursive: true });
    execFileSync(gitPath(), ['init', '--quiet', '--bare', '--initial-branch=main'], { cwd: bare });
    execFileSync(gitPath(), ['init', '--quiet', '--initial-branch=main'], { cwd: repo });
    execFileSync(gitPath(), ['config', 'user.name', 'Test User'], { cwd: repo });
    execFileSync(gitPath(), ['config', 'user.email', 'test@example.invalid'], { cwd: repo });
    execFileSync(gitPath(), ['config', 'commit.gpgsign', 'false'], { cwd: repo });
    execFileSync(gitPath(), ['remote', 'add', 'origin', bare], { cwd: repo });
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'committed-unpushed-staged', scripts: { test: 'node --test' } }),
    );
    execFileSync(gitPath(), ['add', 'package.json'], { cwd: repo });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Initial commit'], { cwd: repo });
    const runRepo = async (...args: string[]) => {
      const start = lines.length;
      const exit = await run(args, host);
      return { exit, text: lines.slice(start).join('\n') };
    };
    assert.equal((await runRepo('init', '--repository', repo)).exit, EXIT.passed);
    assert.equal(
      (await runRepo('agents', 'set', '--repository', repo, '--budget', '16')).exit,
      EXIT.passed,
    );
    execFileSync(gitPath(), ['add', '--all'], { cwd: repo });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Set up Temrax'], { cwd: repo });
    // Stage another version of temrax.config.json, then also hand-edit the working copy.
    const cfgPath = join(repo, 'temrax.config.json');
    const stagedCfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    stagedCfg.router.maxBudgetUsd = 25;
    writeFileSync(cfgPath, JSON.stringify(stagedCfg, null, 2) + '\n');
    execFileSync(gitPath(), ['add', 'temrax.config.json'], { cwd: repo });
    const stagedOnly = await runRepo('agents', 'set', '--repository', repo, '--budget', '17');
    assert.equal(stagedOnly.exit, EXIT.passed, stagedOnly.text);
    assert.match(
      stagedOnly.text,
      /temrax\.config\.json already held changes.*commit the whole file/u,
    );
    const handEdited = JSON.parse(readFileSync(cfgPath, 'utf8'));
    handEdited.router.timeoutMs = 900_000;
    writeFileSync(cfgPath, JSON.stringify(handEdited, null, 2) + '\n');
    const stagedAndEdited = await runRepo('agents', 'set', '--repository', repo, '--budget', '18');
    assert.equal(stagedAndEdited.exit, EXIT.passed, stagedAndEdited.text);
    assert.match(
      stagedAndEdited.text,
      /temrax\.config\.json already held changes.*commit the whole file/u,
    );
  }

  // Situation 1b: unborn HEAD with no origin remote omits git push and tells the user to add origin first.
  {
    const { root, host, lines } = makeHost(t);
    const localOnly = join(root, 'local-only');
    mkdirSync(localOnly, { recursive: true });
    execFileSync(gitPath(), ['init', '--quiet', '--initial-branch=main'], { cwd: localOnly });
    execFileSync(gitPath(), ['config', 'user.name', 'Test User'], { cwd: localOnly });
    execFileSync(gitPath(), ['config', 'user.email', 'test@example.invalid'], { cwd: localOnly });
    execFileSync(gitPath(), ['config', 'commit.gpgsign', 'false'], { cwd: localOnly });
    writeFileSync(
      join(localOnly, 'package.json'),
      JSON.stringify({ name: 'local-only', scripts: { test: 'node --test' } }),
    );
    const runLocal = async (...args: string[]) => {
      const start = lines.length;
      const exit = await run(args, host);
      return { exit, text: lines.slice(start).join('\n') };
    };
    const init = await runLocal('init', '--repository', localOnly);
    assert.equal(init.exit, EXIT.passed, init.text);
    const setRes = await runLocal('agents', 'set', '--repository', localOnly, '--budget', '15');
    assert.equal(setRes.exit, EXIT.passed, setRes.text);
    assert.match(
      setRes.text,
      /Not in effect yet\. This repository has no commits yet\. Add your project files, review "git status", make the first commit, connect "origin" with "git remote add origin <repository-url>", push the main branch with "git push -u origin main", and run "git remote set-head origin --auto"\./u,
    );
    assert.doesNotMatch(setRes.text, /git add .*temrax\.config\.json/u);
    assert.doesNotMatch(setRes.text, /git remote set-head origin main/u);
    execFileSync(gitPath(), ['add', '.'], { cwd: localOnly });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Initial project and Temrax setup'], {
      cwd: localOnly,
    });
  }

  // Situation 1c: local commits exist, but there is no origin remote at all (both before and after setup commit).
  {
    const { root, host, lines } = makeHost(t);
    const localCommitted = join(root, 'local-committed-no-origin');
    const bare = join(root, 'later-origin.git');
    mkdirSync(localCommitted, { recursive: true });
    mkdirSync(bare, { recursive: true });
    execFileSync(gitPath(), ['init', '--quiet', '--bare', '--initial-branch=main'], { cwd: bare });
    execFileSync(gitPath(), ['init', '--quiet', '--initial-branch=main'], { cwd: localCommitted });
    execFileSync(gitPath(), ['config', 'user.name', 'Test User'], { cwd: localCommitted });
    execFileSync(gitPath(), ['config', 'user.email', 'test@example.invalid'], {
      cwd: localCommitted,
    });
    execFileSync(gitPath(), ['config', 'commit.gpgsign', 'false'], { cwd: localCommitted });
    writeFileSync(
      join(localCommitted, 'package.json'),
      JSON.stringify({ name: 'local-committed', scripts: { test: 'node --test' } }),
    );
    execFileSync(gitPath(), ['add', 'package.json'], { cwd: localCommitted });
    execFileSync(gitPath(), ['commit', '--quiet', '-m', 'Initial commit'], { cwd: localCommitted });
    const runLocal = async (...args: string[]) => {
      const start = lines.length;
      const exit = await run(args, host);
      return { exit, text: lines.slice(start).join('\n') };
    };
    const init = await runLocal('init', '--repository', localCommitted);
    assert.equal(init.exit, EXIT.passed, init.text);
    const setRes = await runLocal(
      'agents',
      'set',
      '--repository',
      localCommitted,
      '--budget',
      '15',
    );
    assert.equal(setRes.exit, EXIT.passed, setRes.text);
    assert.doesNotMatch(setRes.text, /git fetch origin|cannot identify origin's main branch/u);
    const cmds = extractCommands(setRes.text);
    assert.equal(cmds.length, 2, setRes.text);
    assert.match(cmds[0]!, /^git add /u);
    assert.match(cmds[1]!, /^git commit -m "Set up Temrax"/u);
    assert.match(setRes.text, /git remote add origin <url>/u);
    assert.match(setRes.text, /git push -u origin main/u);
    assert.match(setRes.text, /git remote set-head origin main/u);
    for (const line of cmds) runPrinted(localCommitted, line, 'cmd');

    // Setup committed locally, still no origin: no-op edit emits no broken empty git add; new edit emits add+commit.
    const sameRes = await runLocal(
      'agents',
      'set',
      '--repository',
      localCommitted,
      '--budget',
      '15',
    );
    assert.equal(sameRes.exit, EXIT.passed, sameRes.text);
    assert.doesNotMatch(sameRes.text, /git add/u);
    assert.match(sameRes.text, /git remote add origin <url>/u);

    const editRes = await runLocal(
      'agents',
      'set',
      '--repository',
      localCommitted,
      '--budget',
      '17',
    );
    assert.equal(editRes.exit, EXIT.passed, editRes.text);
    const editCmds = extractCommands(editRes.text);
    assert.deepEqual(editCmds, [
      'git add temrax.config.json',
      'git commit -m "Set who reviews changes" temrax.config.json',
    ]);
    assert.match(editRes.text, /git remote add origin <url>/u);
    for (const line of editCmds) runPrinted(localCommitted, line, 'cmd');

    // Adding origin and running the told push + set-head brings the setup into effect.
    execFileSync(gitPath(), ['remote', 'add', 'origin', bare], { cwd: localCommitted });
    execFileSync(gitPath(), ['push', '-u', 'origin', 'main'], { cwd: localCommitted });
    execFileSync(gitPath(), ['remote', 'set-head', 'origin', 'main'], { cwd: localCommitted });
    const shown = await runLocal('agents', '--repository', localCommitted);
    assert.equal(shown.exit, EXIT.passed, shown.text);
    assert.match(shown.text, /In effect on origin\/main /u);
    assert.match(shown.text, /In the working folder \([0-9a-f]{12}\): the same\./u);
  }

  // Situation 3: an ordinary clone whose default branch cannot be read gets working recovery commands.
  const clone = makeProject(t, verifyOnly);
  clone.recordMain('--delete');
  const setWait = await runSet(clone, '--budget', '15');
  assert.deepEqual(extractCommands(setWait), [
    'git fetch origin',
    'git remote set-head origin --auto',
  ]);
  assert.match(setWait, /Then run this command again\./u);
  assert.doesNotMatch(setWait, /Set up Temrax/u);
  const applyWait = await clone.run(
    'agents',
    'apply',
    '--repository',
    clone.folder,
    '--setup',
    'review',
    '--writers',
    'claude',
  );
  assert.equal(applyWait.exit, EXIT.passed, applyWait.text);
  assert.deepEqual(extractCommands(applyWait.text), [
    'git fetch origin',
    'git remote set-head origin --auto',
  ]);
  assert.match(applyWait.text, /Then run this command again\./u);
  assert.doesNotMatch(applyWait.text, /Set up Temrax/u);

  // Executing the printed recovery commands restores origin/HEAD so running the command again works.
  for (const line of extractCommands(setWait)) runPrinted(clone.folder, line, 'cmd');
  const afterRecovery = await runSet(clone, '--budget', '15');
  assert.doesNotMatch(afterRecovery, /git remote set-head origin --auto/u);
  assert.match(afterRecovery, /git switch -c temrax-agents/u);
});

test('qa.required agent requires an Anthropic model first on every path, while existing non-Anthropic QA files stay readable and editable elsewhere', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const before = textOf(project);

  // Set, move non-Anthropic up, remove Anthropic first leaving non-Anthropic first, and --unchecked all refuse.
  for (const args of [
    ['--agent', 'qa-engineer', '--models', 'gpt-6.1-sol:high'],
    ['--agent', 'qa-engineer', '--models', 'gpt-6.1-sol:high,claude-opus-5-6:max'],
    ['--agent', 'qa-engineer', '--models', 'gemini-4-carbon:high'],
    ['--agent', 'qa-engineer', '--models', 'google/custom-model:high', '--unchecked'],
  ]) {
    const refused = await project.run('agents', 'set', '--repository', project.folder, ...args);
    assert.equal(refused.exit, EXIT.refused, args.join(' '));
    const parsed = JSON.parse(refused.text) as { refusal: string; message: string };
    assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
    assert.match(parsed.message, /Anthropic/u, parsed.message);
    assert.match(parsed.message, /Nothing was written\./u, parsed.message);
    assert.equal(textOf(project), before, args.join(' '));
  }

  // Rule hangs on qa.required, not on the literal name `qa-engineer`.
  const customQa = wholeMatrixConfig();
  customQa.router.assignments[0] = { role: 'test-planner', profiles: ['opus-max', 'carbon-high'] };
  customQa.qa = { required: [{ role: 'test-planner', paths: 'repository' }] };
  const customProject = makeProject(t, customQa);
  const customBefore = textOf(customProject);
  const customRefused = await customProject.run(
    'agents',
    'set',
    '--repository',
    customProject.folder,
    '--agent',
    'test-planner',
    '--models',
    'gpt-6.1-sol:high',
  );
  assert.equal(customRefused.exit, EXIT.refused);
  assert.match(
    (JSON.parse(customRefused.text) as { message: string }).message,
    /Anthropic.*test-planner|test-planner.*Anthropic/u,
  );
  assert.equal(textOf(customProject), customBefore);

  // Switching qa.required on afterwards (`agents apply --setup review-and-qa`) and `agents apply --qa` refuse non-Anthropic.
  const preQa = example();
  preQa.router.assignments.push({ role: 'qa-engineer', profiles: ['openai-review'] });
  const preQaProject = makeProject(t, preQa);
  const preQaBefore = textOf(preQaProject);
  const switchOnRefused = await preQaProject.run(
    'agents',
    'apply',
    '--repository',
    preQaProject.folder,
    '--setup',
    'review-and-qa',
    '--writers',
    'claude',
  );
  assert.equal(switchOnRefused.exit, EXIT.refused);
  assert.match((JSON.parse(switchOnRefused.text) as { message: string }).message, /Anthropic/u);
  assert.equal(textOf(preQaProject), preQaBefore);
  const applyQaRefused = await preQaProject.run(
    'agents',
    'apply',
    '--repository',
    preQaProject.folder,
    '--setup',
    'review-and-qa',
    '--writers',
    'claude',
    '--qa',
    'gpt-6.1-sol:high',
  );
  assert.equal(applyQaRefused.exit, EXIT.refused);
  assert.match((JSON.parse(applyQaRefused.text) as { message: string }).message, /Anthropic/u);
  assert.equal(textOf(preQaProject), preQaBefore);

  // --image must also obey qa.required when qa.required names image-checker.
  {
    const imgQa = wholeMatrixConfig();
    imgQa.qa = { required: [{ role: 'image-checker', paths: 'repository' }] };
    imgQa.router.assignments[2] = { role: 'image-checker', profiles: ['opus-max'] };
    const imgQaProject = makeProject(t, imgQa);
    const imgBefore = textOf(imgQaProject);
    for (const args of [
      ['--image', 'gpt-6.1-sol:high'],
      ['--image', 'on'],
    ]) {
      const refused = await imgQaProject.run(
        'agents',
        'set',
        '--repository',
        imgQaProject.folder,
        ...args,
      );
      assert.equal(refused.exit, EXIT.refused, args.join(' '));
      const parsed = JSON.parse(refused.text) as { refusal: string; message: string };
      assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
      assert.match(parsed.message, /Anthropic/u, parsed.message);
      assert.equal(textOf(imgQaProject), imgBefore, args.join(' '));
    }
    await runSet(imgQaProject, '--image', 'off');
    assert.equal(
      fileOf(imgQaProject).router.assignments.some(
        (entry: { role: string }) => entry.role === 'image-checker',
      ),
      false,
    );
  }

  // Valid counterpart: Anthropic first with a foreign model behind stays allowed.
  await runSet(
    project,
    '--agent',
    'qa-engineer',
    '--models',
    'claude-sonnet-5-6:high,gpt-6.1-sol:high',
  );
  const updated = fileOf(project);
  const qaFirst = updated.router.assignments.find(
    (entry: { role: string }) => entry.role === 'qa-engineer',
  ).profiles[0];
  const qaProfile = updated.models.find((entry: { id: string }) => entry.id === qaFirst);
  assert.equal(qaProfile.provider, 'anthropic');

  // Existing file already holding a non-Anthropic QA model stays readable and editable elsewhere.
  const legacy = wholeMatrixConfig();
  legacy.router.assignments[0] = { role: 'qa-engineer', profiles: ['astra-high'] };
  const legacyProject = makeProject(t, legacy);
  const shown = await legacyProject.show();
  assert.match(shown.text, /qa-engineer/u);
  await runSet(
    legacyProject,
    '--budget',
    '22',
    '--agent',
    'architect',
    '--client',
    'codex',
    '--models',
    'gpt-6.1-sol:medium',
  );
  const afterOtherEdit = fileOf(legacyProject);
  assert.equal(afterOtherEdit.router.maxBudgetUsd, 22);
  assert.deepEqual(
    afterOtherEdit.router.assignments.find(
      (entry: { role: string }) => entry.role === 'qa-engineer',
    ).profiles,
    ['astra-high'],
  );
  await runSet(legacyProject, '--agent', 'qa-engineer', '--remove');
  assert.equal(fileOf(legacyProject).qa, undefined);
});

test('profiles whose model appears in review.writtenBy[].model are not removed on edit', async (t) => {
  const cfg = wholeMatrixConfig();
  cfg.review.writtenBy = [
    { role: 'review', model: 'claude-sonnet-5-6', profiles: ['astra-high'] } as unknown as {
      role: string;
      family: string;
      profiles: string[];
    },
  ];
  // Ensure sonnet-high is referenced only by implementer@claude-code (and by model name in writtenBy).
  cfg.agents = [{ agent: 'implementer', client: 'claude-code', profiles: ['sonnet-high'] }];
  const project = makeProject(t, cfg);

  await runSet(
    project,
    '--agent',
    'implementer',
    '--client',
    'claude-code',
    '--models',
    'claude-opus-5-6:high',
  );
  assert.ok(
    fileOf(project).models.some((m: { model: string }) => m.model === 'claude-sonnet-5-6'),
    'expected model referenced by review.writtenBy[].model to remain in models',
  );
  resolveConfig({ project: textOf(project) });

  // Also stays intact when the client cell is removed completely.
  await runSet(project, '--agent', 'implementer', '--client', 'claude-code', '--remove');
  assert.ok(fileOf(project).models.some((m: { model: string }) => m.model === 'claude-sonnet-5-6'));
  resolveConfig({ project: textOf(project) });
});

test('agents set --pay api defaults missing budget to 10 with notice, keeps existing budget, and refuses explicit 0 without writing', async (t) => {
  const withoutBudget = {
    ...wholeMatrixConfig(),
    router: {
      route: 'subscription-only',
      budgetPolicy: 'stop',
      timeoutMs: 1_800_000,
      assignments: wholeMatrixConfig().router.assignments,
    },
  };
  const project = makeProject(t, withoutBudget);
  const out = await runSet(project, '--pay', 'api');
  assert.equal(fileOf(project).router.maxBudgetUsd, 10);
  const noticeLines = out
    .split('\n')
    .filter((line) => /\b10\b/u.test(line) && /--budget/u.test(line));
  assert.equal(noticeLines.length, 1, out);

  // Explicit --budget emits no default-budget notice.
  const explicitProject = makeProject(t, withoutBudget);
  const explicitOut = await runSet(explicitProject, '--pay', 'api', '--budget', '25');
  assert.equal(fileOf(explicitProject).router.maxBudgetUsd, 25);
  assert.doesNotMatch(explicitOut, /--budget/u);

  // Existing positive maxBudgetUsd (5) stays untouched with no default-budget notice.
  const existingBudget = {
    ...withoutBudget,
    router: { ...withoutBudget.router, maxBudgetUsd: 5 },
  };
  const existingProject = makeProject(t, existingBudget);
  const existingOut = await runSet(existingProject, '--pay', 'api');
  assert.equal(fileOf(existingProject).router.maxBudgetUsd, 5);
  assert.doesNotMatch(existingOut, /--budget/u);

  // Explicit 0 in the file is refused (never becomes 10 silently), writes nothing, and names --budget.
  const zeroBudget = {
    ...withoutBudget,
    router: { ...withoutBudget.router, maxBudgetUsd: 0 },
  };
  const zeroProject = makeProject(t, zeroBudget);
  const zeroBefore = textOf(zeroProject);
  const zeroRefused = await zeroProject.run(
    'agents',
    'set',
    '--repository',
    zeroProject.folder,
    '--pay',
    'api',
  );
  assert.equal(zeroRefused.exit, EXIT.refused);
  const zeroParsed = JSON.parse(zeroRefused.text) as { refusal: string; message: string };
  assert.equal(zeroParsed.refusal, 'budget_exceeded');
  assert.match(zeroParsed.message, /--budget/u);
  assert.match(zeroParsed.message, /Nothing was written\./u);
  assert.equal(textOf(zeroProject), zeroBefore);

  // Explicit 0 with budgetPolicy "warn" refuses --pay api too, without claiming no paid job starts.
  const warnZeroProject = makeProject(t, {
    ...withoutBudget,
    router: { ...withoutBudget.router, maxBudgetUsd: 0, budgetPolicy: 'warn' },
  });
  const warnZeroBefore = textOf(warnZeroProject);
  const warnZeroRefused = await warnZeroProject.run(
    'agents',
    'set',
    '--repository',
    warnZeroProject.folder,
    '--pay',
    'api',
  );
  assert.equal(warnZeroRefused.exit, EXIT.refused);
  const warnZeroParsed = JSON.parse(warnZeroRefused.text) as { refusal: string; message: string };
  assert.equal(warnZeroParsed.refusal, 'budget_exceeded');
  assert.match(warnZeroParsed.message, /allows charges with a warning/u);
  assert.doesNotMatch(warnZeroParsed.message, /no paid job starts/u);
  assert.match(warnZeroParsed.message, /--budget/u);
  assert.equal(textOf(warnZeroProject), warnZeroBefore);

  // Passing an explicit positive --budget alongside --pay api succeeds even when the file had 0.
  await runSet(zeroProject, '--pay', 'api', '--budget', '10');
  assert.equal(fileOf(zeroProject).router.maxBudgetUsd, 10);
});

test('non-GitHub remotes omit gh pr create and tell the user to open a PR at their Git host', async (t) => {
  const project = makeProject(t, verifyOnly);
  const setOrigin = (url: string) =>
    execFileSync(gitPath(), ['-C', project.folder, 'remote', 'set-url', 'origin', url], {
      stdio: 'pipe',
    });

  for (const url of [
    'https://gitlab.example/team/service.git',
    'git@bitbucket.org:team/service.git',
    'https://git.example.invalid/example/storefront.git',
  ]) {
    setOrigin(url);
    const setOut = await runSet(project, '--budget', '15');
    assert.doesNotMatch(setOut, /\bgh pr create\b/u, `${url}\n${setOut}`);
    assert.match(setOut, /  Open a pull request for this branch at your Git host\.\n/u, url);

    const applyOut = await project.run(
      'agents',
      'apply',
      '--repository',
      project.folder,
      '--setup',
      'review',
      '--writers',
      'claude',
    );
    assert.equal(applyOut.exit, EXIT.passed, applyOut.text);
    assert.doesNotMatch(applyOut.text, /\bgh pr create\b/u, `${url}\n${applyOut.text}`);
    assert.match(applyOut.text, /  Open a pull request for this branch at your Git host\.\n/u, url);
  }

  // Counterpart: GitHub HTTPS and SSH remotes still print `gh pr create --fill`.
  for (const url of [
    'https://github.com/example/service.git',
    'git@github.com:example/service.git',
  ]) {
    setOrigin(url);
    const setOut = await runSet(project, '--budget', '18');
    assert.match(setOut, /  gh pr create --fill\n/u, `${url}\n${setOut}`);
    assert.doesNotMatch(setOut, /Open a pull request for this branch at your Git host\./u, url);
  }
});

test('Removing review never gives a candidate-only QA release access to the base', () => {
  const setup = applyTemplate(verifyOnly as ConfigFile, { setup: 'review', writers: ['claude'] });
  for (const operations of [['qa'], ['review', 'qa']] as const) {
    for (const sides of [['candidate'], ['base', 'candidate']] as const) {
      const grant = { provider: 'openai', operations, sides, attachments: false };
      const file = { ...setup, security: { ...setup.security, providerData: [grant] } };
      const config = resolveConfig({ project: JSON.stringify(file) });
      const changed = applyAgentEdits(file, config, [
        { agent: 'review', client: null, remove: true, models: [], callerModel: false },
      ]);
      const off = applyTemplate(file, { setup: 'verify', writers: [] });
      const expected = operations.length === 2 && sides.length === 2 ? ['base'] : sides;
      for (const next of [changed, off]) {
        assert.deepEqual(next.security?.providerData, [
          { ...grant, operations: ['qa'], sides: expected },
        ]);
      }
    }
  }
});
