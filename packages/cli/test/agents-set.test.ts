// `temrax agents set`: edits one or more cells of the whole agent matrix (`agents` and
// `router.assignments`), Smart API Router settings (payment, limits, provider data releases,
// image checker), merge handover (`operation.merge`), and `observation.collectAfterDelivery`.
// Verifies the written file is accepted and produces the expected matrix, refusals write nothing,
// unrelated sections stay byte for byte, and no key values enter files or output.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { providerDataOf } from '@temrax/router';
import { agentsReport, agentsState } from '../src/agents.ts';
import { editJson } from '../src/agents/json-edit.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import { fingerprintOf } from '../src/agents/read.ts';
import { applyAgentEdits } from '../src/agents/set.ts';
import { EXIT } from '../src/outcome.ts';
import { criterionLine } from '../src/procedure.ts';
import { example, makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { gitPath, KEY_VALUE } from './support/world.ts';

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
