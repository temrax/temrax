// `temrax roles set`: edits one or more cells of the whole role matrix (`clientRoles` and
// `router.assignments`), including multi-review files that `roles apply` refuses. Verifies the
// written file is accepted and produces the expected matrix, refusals write nothing, and unknown
// sections stay byte for byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { describeRoles } from '../src/roles/matrix.ts';
import { fingerprintOf } from '../src/roles/read.ts';
import { example, makeProject, READY, verifyOnly } from './support/roles-world.ts';
import { gitPath, makeHost } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project) => JSON.parse(textOf(project));

async function runSet(project: Project, ...options: string[]) {
  const answer = await project.run('roles', 'set', '--repository', project.folder, ...options);
  assert.equal(answer.exit, EXIT.passed, answer.text);
  return answer.text;
}

/** A multi-review schema v10 matrix with client roles and several Temrax roles. */
function wholeMatrixConfig() {
  return {
    schemaVersion: 10,
    router: {
      route: 'subscription-only',
      assignments: [
        { role: 'qa-engineer', profiles: ['opus-max', 'carbon-high', 'astra-max'] },
        { role: 'review-of-claude', profiles: ['astra-high', 'neon-xhigh'] },
        { role: 'review-of-sol', profiles: ['opus-high', 'neon-xhigh'] },
        { role: 'image', profiles: ['terra-max', 'helium-xhigh'] },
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
        id: 'astra-xhigh',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'xhigh',
      },
      {
        id: 'neon-xhigh',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-neon',
        effort: 'xhigh',
      },
      { id: 'astra-max', provider: 'openai', family: 'gpt', model: 'gpt-6.3-astra', effort: 'max' },
      {
        id: 'carbon-high',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-carbon',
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
        id: 'astra-high',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.3-astra',
        effort: 'high',
      },
      {
        id: 'neon-high',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-4-neon',
        effort: 'high',
      },
      {
        id: 'sonnet-high',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-sonnet-5-6',
        effort: 'high',
      },
      {
        id: 'haiku-low',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-haiku-5-5',
        effort: 'low',
      },
      {
        id: 'sol-medium',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-6.1-sol',
        effort: 'medium',
      },
      {
        id: 'helium-high',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-helium',
        effort: 'high',
      },
      {
        id: 'opus-max',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-opus-5-6',
        effort: 'max',
      },
      { id: 'terra-max', provider: 'openai', family: 'gpt', model: 'gpt-6.1-terra', effort: 'max' },
      {
        id: 'helium-xhigh',
        provider: 'google',
        family: 'gemini',
        model: 'gemini-helium',
        effort: 'xhigh',
      },
    ],
    clientRoles: [
      { role: 'architect', client: 'claude-code', profiles: ['fable-high'] },
      { role: 'architect', client: 'codex', profiles: ['astra-xhigh'] },
      { role: 'architect', client: 'antigravity', profiles: ['neon-xhigh'] },
      { role: 'implementer', client: 'claude-code', profiles: ['opus-high'] },
      { role: 'implementer', client: 'codex', profiles: ['astra-high'] },
      { role: 'implementer', client: 'antigravity', profiles: ['neon-high'] },
      {
        role: 'helper',
        client: 'claude-code',
        callerModel: true,
        profiles: ['sonnet-high', 'haiku-low'],
      },
      { role: 'helper', client: 'codex', profiles: ['sol-medium'] },
      { role: 'helper', client: 'antigravity', profiles: ['helium-high'] },
    ],
    review: {
      required: [
        { role: 'review-of-claude', paths: 'repository' },
        { role: 'review-of-sol', paths: 'repository' },
      ],
      familyPolicy: [
        { role: 'review-of-claude', policy: 'other-family' },
        { role: 'review-of-sol', policy: 'other-family' },
        { role: 'qa-engineer', policy: 'any' },
      ],
    },
    qa: { required: [{ role: 'qa-engineer', paths: 'repository' }] },
    security: {
      providerData: [
        {
          provider: 'openai',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'anthropic',
          operations: ['qa', 'review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
        {
          provider: 'google',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: false,
        },
      ],
    },
  };
}

test('changes one client cell and one Temrax cell in a multi-review matrix with a minimal git diff', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const fp = fingerprintOf(textOf(project));
  const out = await runSet(
    project,
    '--role',
    'implementer',
    '--client',
    'claude-code',
    '--models',
    'claude-sonnet-5-6:high,claude-opus-5-6:high',
    '--role',
    'review-of-claude',
    '--models',
    'gpt-6.3-astra:xhigh,gemini-4-neon:xhigh',
    '--expect',
    fp,
  );
  assert.match(out, /Written: temrax\.config\.json/u);
  assert.match(out, /Not in effect yet\. To bring the file to origin\/trunk:/u);

  const written = textOf(project);
  const config = resolveConfig({ project: written });
  const matrix = describeRoles(config, READY);
  const impl = matrix.matrix.find((row) => row.role === 'implementer')!;
  assert.deepEqual(
    impl.set['claude-code']?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['claude-sonnet-5-6:high', 'claude-opus-5-6:high'],
  );
  // Sibling client cells for the same role stay untouched.
  assert.deepEqual(
    impl.set.codex?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gpt-6.3-astra:high'],
  );
  const rev = matrix.matrix.find((row) => row.role === 'review-of-claude')!;
  assert.deepEqual(
    rev.set.temrax?.profiles.map((p) => `${p.model}:${p.effort}`),
    ['gpt-6.3-astra:xhigh', 'gemini-4-neon:xhigh'],
  );

  // `git diff` touches only the two changed profile lists — no reformatting of other cells or models.
  const diff = execFileSync(
    gitPath(),
    ['-C', project.folder, 'diff', '--unified=0', 'temrax.config.json'],
    {
      encoding: 'utf8',
    },
  );
  assert.doesNotMatch(diff, /architect|helper|review-of-sol|qa-engineer|image/u);
  assert.match(diff, /"astra-xhigh"/u);
  assert.match(diff, /"sonnet-high"/u);
});

test('supports callerModel, adding roles, custom models, removing cells, and marked warnings', async (t) => {
  const project = makeProject(t, example());
  const fp = fingerprintOf(textOf(project));

  // Add a client role with callerModel + custom model (cost unknown), and switch review to Google.
  const added = await runSet(
    project,
    '--role',
    'helper',
    '--client',
    'claude-code',
    '--models',
    'caller,anthropic/claude-custom-preview:high',
    '--role',
    'review',
    '--models',
    'gemini-4-neon:xhigh,gpt-6.1-sol:xhigh',
    '--expect',
    fp,
  );
  assert.match(added, /Check: Google may receive project data: review, base and candidate\./u);
  const afterAdd = fileOf(project);
  assert.equal(afterAdd.schemaVersion, 10);
  const cfgAdd = resolveConfig({ project: textOf(project) });
  const mAdd = describeRoles(cfgAdd, READY);
  const helperCell = mAdd.matrix.find((r) => r.role === 'helper')?.set['claude-code'];
  assert.equal(helperCell?.callerModel, true);
  assert.deepEqual(
    helperCell?.profiles.map((p) => `${p.provider}/${p.model}:${p.effort}`),
    ['anthropic/claude-custom-preview:high'],
  );

  // Now remove the required review role and the client helper cell in one call.
  const fp2 = fingerprintOf(textOf(project));
  const removed = await runSet(
    project,
    '--role',
    'review',
    '--remove',
    '--role',
    'helper',
    '--client',
    'claude-code',
    '--remove',
    '--expect',
    fp2,
  );
  assert.match(removed, /Check: Review turns off for role review\./u);
  assert.match(removed, /Google no longer receives project data\./u);
  assert.match(removed, /OpenAI no longer receives project data\./u);
  const cfgRem = resolveConfig({ project: textOf(project) });
  assert.equal(describeRoles(cfgRem, READY).setup, 'verify');
  assert.equal(fileOf(project).clientRoles, undefined);
});

test('unknown sections and untouched entries stay byte for byte', async (t) => {
  const project = makeProject(t, verifyOnly);
  const foreign = [
    '"execution":   { "slots": {"load": 3,\r\n\t\t"lanes": 1} }',
    '"observation":   { "destination": "file",  "freeText": false }',
    '{"id": "worker", "provider": "openai", "family": "gpt",  "model": "gpt-6.3-astra", "effort": "high"}',
    '{ "role": "architect",   "client": "codex", "profiles": ["worker"] }',
  ];
  const [slots, obs, worker, codexArch] = foreign;
  const start = [
    '{',
    '\t"schemaVersion": 10,',
    `\t${slots},`,
    `\t${obs},`,
    '',
    '\t"models": [',
    `\t\t${worker}`,
    '\t],',
    '\t"clientRoles": [',
    `\t\t${codexArch}`,
    '\t],',
    '\t"operation": {"mode":"single-user"}',
    '}',
    '',
  ].join('\r\n');
  writeFileSync(join(project.folder, 'temrax.config.json'), start);

  await runSet(
    project,
    '--role',
    'architect',
    '--client',
    'claude-code',
    '--models',
    'claude-fable-5-2:high',
    '--expect',
    fingerprintOf(start),
  );
  const written = textOf(project);
  for (const snippet of foreign) assert.ok(written.includes(snippet), snippet);
  assert.doesNotMatch(written, /[^\r]\n/u);
  resolveConfig({ project: written });
});

test('refuses changed fingerprint, invalid values, and client/Temrax conflicts without writing', async (t) => {
  const project = makeProject(t, wholeMatrixConfig());
  const start = textOf(project);
  const names = readdirSync(project.folder);

  const refusals: Readonly<Record<string, readonly (readonly string[])[]>> = {
    missing_option: [[], ['--role', 'architect']],
    invalid_option: [
      ['--role', 'Architect', '--models', 'gpt-6.1-sol:high'],
      ['--role', '<script>', '--models', 'gpt-6.1-sol:high'],
      ['--role', 'architect', '--client', 'unknown-client', '--models', 'gpt-6.1-sol:high'],
      ['--role', 'architect', '--models', 'gpt-6.1-sol:extreme'],
      ['--role', 'architect', '--models', 'nameless:high'],
      ['--role', 'architect', '--models', 'caller'],
      ['--role', 'architect', '--client', 'codex', '--models', 'gpt-6.1-sol:high', '--remove'],
      ['--role', 'architect', '--client', 'codex', '--models', 'gpt-6.1-sol:high,gpt-6.1-sol:high'],
      [
        '--role',
        'architect',
        '--client',
        'codex',
        '--models',
        'gpt-6.1-sol:high',
        '--role',
        'architect',
        '--client',
        'codex',
        '--models',
        'gpt-6.3-astra:high',
      ],
      [
        '--role',
        'architect',
        '--client',
        'codex',
        '--models',
        'gpt-6.1-sol:high',
        '--expect',
        'bad',
      ],
    ],
    config_changed: [
      [
        '--role',
        'architect',
        '--client',
        'codex',
        '--models',
        'gpt-6.1-sol:high',
        '--expect',
        '000000000000',
      ],
    ],
    client_role_routed: [
      ['--role', 'review-of-claude', '--client', 'codex', '--models', 'gpt-6.1-sol:high'],
      ['--role', 'architect', '--models', 'gpt-6.1-sol:high'],
    ],
  };

  for (const [code, calls] of Object.entries(refusals)) {
    for (const options of calls) {
      const answer = await project.run('roles', 'set', '--repository', project.folder, ...options);
      assert.equal(answer.exit, EXIT.refused, options.join(' '));
      assert.equal(JSON.parse(answer.text).refusal, code, options.join(' '));
      assert.equal(textOf(project), start);
    }
  }
  assert.deepEqual(readdirSync(project.folder), names);
});

test('refuses a symlinked configuration file without writing', async (t) => {
  const project = makeProject(t, verifyOnly);
  const target = join(project.folder, 'elsewhere.json');
  const original = textOf(project);
  writeFileSync(target, original);
  unlinkSync(join(project.folder, 'temrax.config.json'));
  try {
    symlinkSync(target, join(project.folder, 'temrax.config.json'));
  } catch {
    t.skip('file symlinks require elevated privilege on this Windows host');
    return;
  }
  const answer = await project.run(
    'roles',
    'set',
    '--repository',
    project.folder,
    '--role',
    'helper',
    '--client',
    'codex',
    '--models',
    'gpt-6.1-sol:medium',
  );
  assert.equal(answer.exit, EXIT.refused);
  assert.equal(JSON.parse(answer.text).refusal, 'config_refused');
  assert.equal(readFileSync(target, 'utf8'), original);
});

test('help prints every option without needing a project', async (t) => {
  const { host, lines } = makeHost(t);
  for (const flag of ['--help', '-h']) {
    assert.equal(await run(['roles', 'set', flag], host), EXIT.passed);
    const text = lines.at(-1)!;
    assert.match(text, /^temrax roles set --role /u);
    for (const option of ['--client', '--models', '--remove', '--expect'])
      assert.ok(text.includes(option), option);
  }
});
