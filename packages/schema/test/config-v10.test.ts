// Configuration 10 against the rules in `docs/design/test-commands.md`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import v9 from '@temrax/schema/config-v9.schema.json' with { type: 'json' };
import v10 from '@temrax/schema/config-v10.schema.json' with { type: 'json' };

const command = {
  name: 'tests',
  tool: 'tool',
  args: ['test', '--out={reports}/a.xml'],
  format: 'junit-xml',
  reports: [{ files: '{reports}/a.xml' }],
};
const wrapped = {
  ...command,
  name: 'wrapped',
  cwd: 'app',
  tool: './run',
  wrapper: ['app/run', 'app/run.cmd'],
};
const document = (stack: object) => JSON.stringify({ schemaVersion: 10, evidence: { stack } });
const commands = (...list: object[]) => document({ adapter: 'command', commands: list });
const places = (...reports: object[]) => commands({ ...command, reports });
const code = (text: string) => {
  try {
    parseConfig(text);
    return 'accepted';
  } catch (error) {
    return (error as { code?: string }).code;
  }
};

test('only configuration 10 can switch off the collection after a delivery', () => {
  const text = (schemaVersion: number, value: unknown) =>
    JSON.stringify({ schemaVersion, observation: { collectAfterDelivery: value } });
  assert.deepEqual([text(10, false), text(10, true), text(10, 'no'), text(9, false)].map(code), [
    'accepted',
    'accepted',
    'invalid_document',
    'invalid_document',
  ]);
});

test('a team check cannot be combined with an Enterprise host', () => {
  for (const teamCheck of ['workflow-pr', 'workflow-queue']) {
    const project = { schemaVersion: 10, teamCheck };
    assert.equal(code(JSON.stringify(project)), 'accepted');
    assert.equal(
      code(JSON.stringify({ ...project, githubHost: 'division.ghe.com' })),
      'team_check_host',
    );
  }
});

test('only version 10 pins a single DNS host, without a scheme, path or port', () => {
  for (const githubHost of ['org.ghe.com', 'git.example.org', 'github.com'])
    assert.equal(code(JSON.stringify({ schemaVersion: 10, githubHost })), 'accepted');
  for (const githubHost of [
    '',
    ['git.example.org'],
    'https://git.example.org',
    'git',
    'a..com',
    '-x.com',
    'git.example.org/',
    'git.example.org:443',
    'git.example.org\n',
    'A.org',
    1,
    null,
  ])
    assert.equal(code(JSON.stringify({ schemaVersion: 10, githubHost })), 'invalid_document');
  assert.equal(
    code(JSON.stringify({ schemaVersion: 9, githubHost: 'org.ghe.com' })),
    'invalid_document',
  );
});

test('only configuration 10 writes down agents of a client, each once and with a model', () => {
  const text = (agents: unknown, schemaVersion = 10, routed: string[] = []) =>
    JSON.stringify({
      schemaVersion,
      router: { assignments: routed.map((role) => ({ role, profiles: ['large'] })) },
      models: ['large', 'small'].map((id) => ({
        ...{ id, provider: 'example', family: 'sample', model: id, effort: 'high' },
      })),
      agents,
    });
  const architect = { agent: 'architect', client: 'codex', profiles: ['large', 'small'] };
  const helper = { agent: 'helper', client: 'claude-code', callerModel: true };
  const whole = [architect, { ...architect, client: 'antigravity' }, helper];
  for (const agents of [[], [architect], whole, [{ ...helper, profiles: ['small'] }]])
    assert.equal(code(text(agents)), 'accepted');
  assert.equal(code(text(whole, 10, ['review'])), 'accepted');
  for (let version = 1; version < 10; version += 1) {
    assert.equal(code(text([architect], version)), 'invalid_document', `version ${version}`);
    assert.equal(code(text(undefined, version)), 'accepted', `version ${version}`);
  }
  for (const [reason, agent] of [
    ['no model', { agent: 'architect', client: 'codex' }],
    ['no profile in the list', { ...architect, profiles: [] }],
    ['a profile twice', { ...architect, profiles: ['large', 'large'] }],
    ['a client Temrax does not know', { ...architect, client: 'claude' }],
    ['a name that is no identifier', { ...architect, agent: 'The architect' }],
    ['a negated switch', { ...helper, callerModel: false }],
    ['a field nobody knows', { ...architect, effort: 'high' }],
  ] as const)
    assert.equal(code(text([agent])), 'invalid_document', reason);
  assert.equal(code(text([architect, { ...architect, profiles: ['small'] }])), 'invalid_document');
  // The names of the time before the first release are gone.
  const former = { ...JSON.parse(text([])), clientRoles: [{ role: 'architect', client: 'codex' }] };
  assert.equal(code(JSON.stringify(former)), 'invalid_document');
  assert.equal(code(text([{ ...architect, role: 'architect' }])), 'invalid_document');
  // One agent, one place: Temrax starts what the router assigns.
  assert.equal(code(text(whole, 10, ['architect'])), 'agent_routed');
});

test('only configuration 10 allows up to 50 review rounds', () => {
  const text = (schemaVersion: number, rounds: unknown) =>
    JSON.stringify({ schemaVersion, review: { rounds } });
  for (const rounds of [1, 10, 11, 12, 20]) assert.equal(code(text(10, rounds)), 'accepted');
  for (let rounds = 21; rounds <= 50; rounds++) {
    assert.deepEqual(parseConfig(text(10, rounds)), { schemaVersion: 10, review: { rounds } });
  }
  for (const rounds of [-1, 0, 51, 1.5, '12'])
    assert.equal(code(text(10, rounds)), 'invalid_document');
  assert.equal(code(text(9, 10)), 'accepted');
  for (const rounds of [11, 20]) assert.equal(code(text(9, rounds)), 'invalid_document');
});

test('configuration 10 adds only the test commands, environment names, a host, two switches, agents of a client, reviewers for an author and up to 50 review rounds', () => {
  const bytes = readFileSync(new URL('../config-v9.schema.json', import.meta.url), 'utf8');
  assert.equal(
    createHash('sha256').update(bytes.replaceAll('\r\n', '\n')).digest('hex'),
    'c22896f6fa9e98cacf5d90f9a02cc95ca2c42580e869666ee49860fbc61e5638',
  );
  const {
    repositoryFolder,
    environmentName,
    reportPattern,
    modulePattern,
    testCommand,
    pathScope,
    clientAgent,
    writtenBy,
    ...definitions
  } = structuredClone(v10.$defs);
  const { githubHost, agents, teamCheck, ...properties } = v10.properties;
  assert.deepEqual(githubHost, {
    type: 'string',
    pattern:
      '^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$',
  });
  const { collectAfterDelivery, ...observation } = definitions.observation.properties;
  assert.ok(collectAfterDelivery);
  assert.ok(repositoryFolder && environmentName && reportPattern && modulePattern && testCommand);
  assert.deepEqual(pathScope, v9.$defs.requiredReview.properties.paths);
  assert.deepEqual(definitions.requiredReview.properties.paths, { $ref: '#/$defs/pathScope' });
  assert.deepEqual(testCommand.properties.paths, definitions.requiredReview.properties.paths);
  assert.ok(clientAgent && agents);
  const { writtenBy: entries, ...review } = definitions.review.properties;
  assert.ok(writtenBy && entries);
  assert.equal(review.rounds.maximum, 50);
  const { commands: added, environment, ...stack } = definitions.stackSettings.properties;
  assert.ok(added && environment);
  assert.deepEqual(teamCheck, { enum: ['workflow-pr', 'workflow-queue'] });
  assert.deepEqual(
    {
      ...v10,
      title: v9.title,
      properties: { ...properties, schemaVersion: { const: 9 } },
      $defs: {
        ...definitions,
        observation: { ...definitions.observation, properties: observation },
        requiredReview: {
          ...definitions.requiredReview,
          properties: { ...definitions.requiredReview.properties, paths: pathScope },
        },
        stackSettings: { ...definitions.stackSettings, properties: stack },
        review: {
          ...definitions.review,
          properties: { ...review, rounds: { ...review.rounds, maximum: 10 } },
        },
      },
    },
    v9,
  );
});

test('a version 10 document names commands, reports and variables; version 9 refuses them', () => {
  for (const text of [
    JSON.stringify({ schemaVersion: 10, teamCheck: 'workflow-pr' }),
    JSON.stringify({ schemaVersion: 10, teamCheck: 'workflow-queue' }),
    commands(command),
    commands(wrapped, command),
    commands({ ...command, args: undefined, reports: 'stdout' }),
    places({ files: '{reports}/a.xml' }, { files: '**/target/reports/TEST-*.xml' }),
    places({
      files: '{module}/target/r/TEST-*.xml',
      modules: ['{module}/src/test/**/*Test.java', '!old', '!.'],
    }),
    places({ files: '{reports}/a.xml' }, { files: '{module}/it/TEST-*.xml', optional: true }),
    places({ files: 'report.xml' }),
    commands({ ...command, format: 'a-format-of-tomorrow' }),
    document({ adapter: 'python', environment: ['JAVA_HOME', 'GOPRIVATE', 'ProgramFiles(x86)'] }),
  ]) {
    assert.equal(code(text), 'accepted', text);
    assert.equal(code(text.replace('"schemaVersion":10', '"schemaVersion":9')), 'invalid_document');
  }
});

test('a command that does not say exactly what runs and where its reports lie is refused', () => {
  for (const [reason, text] of [
    ['no command', document({ commands: [] })],
    ['same name twice', commands(command, command)],
    ['a command line as the tool', commands({ ...command, tool: 'mvn verify' })],
    ['an absolute tool', commands({ ...command, tool: '/usr/bin/tool' })],
    ['a tool in a folder', commands({ ...command, tool: './bin/run', wrapper: ['bin/run'] })],
    ['a wrapper script without its files', commands({ ...wrapped, wrapper: undefined })],
    ['wrapper files without the script', commands({ ...wrapped, wrapper: ['app/run.cmd'] })],
    ['wrapper files of another folder', commands({ ...wrapped, wrapper: ['run'] })],
    ['wrapper files for a program', commands({ ...command, wrapper: ['tool'] })],
    ['a folder outside', commands({ ...command, cwd: '../other' })],
    ['a line break in an argument', commands({ ...command, args: ['{reports}\n'] })],
    ['no report', commands({ ...command, reports: undefined })],
    ['an empty report list', places()],
    ['the run folder without an argument', commands({ ...command, args: ['test'] })],
    ['a report outside', places({ files: '../a.xml' })],
    ['a report inside .git', places({ files: '.git/reports/*.xml' })],
    ['no fixed folder', places({ files: '**/*.xml' })],
    ['only a wildcard folder', places({ files: '*/a.xml' })],
    ['a folder as the report', places({ files: 'target/**' })],
    ['a wildcard inside a folder wildcard', places({ files: 'target/a**/a.xml' })],
    [
      'modules without a module',
      places({ files: 'target/a.xml', modules: ['{module}/src/*.java'] }),
    ],
    [
      'modules without the placeholder',
      places({ files: '{module}/t/a.xml', modules: ['src/*.j'] }),
    ],
    ['only folders without a report', places({ files: '{module}/t/a.xml', modules: ['!old'] })],
    ['only optional reports', places({ files: 'target/a.xml', optional: true })],
    [
      'an optional report with modules',
      places(
        { files: 'a.xml' },
        { files: '{module}/t/b.xml', modules: ['{module}/src/*.j'], optional: true },
      ),
    ],
  ] as const)
    assert.equal(code(text), 'invalid_document', reason);
});

test('configuration 10 accepts up to 64 test commands and refuses 65 while keeping per-command limits at 32', () => {
  const list = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ ...command, name: `tests-${index + 1}` }));
  assert.equal(code(commands(...list(64))), 'accepted');
  assert.equal(code(commands(...list(65))), 'invalid_document');
  const reportList = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ files: `{reports}/r-${index + 1}.xml` }));
  assert.equal(code(places(...reportList(32))), 'accepted');
  assert.equal(code(places(...reportList(33))), 'invalid_document');
  assert.equal(code(commands({ ...command, name: 'a'.repeat(32) })), 'accepted');
  assert.equal(code(commands({ ...command, name: 'a'.repeat(33) })), 'invalid_document');
});

test('names of credentials and of variables that change the watching program are refused', () => {
  for (const name of [
    'TEMRAX_PYTHON',
    'GITHUB_TOKEN',
    'githubToken',
    'CLIENT_SECRET',
    'DB_PASSWORD',
    'DB_PWD',
    'NUGET_APIKEY',
    'NUGET_API_KEY',
    'SIGNING_KEYS',
    'GITLAB_PAT',
    'NPM_CONFIG__AUTH',
    'SESSION_COOKIE',
    'AWS_CREDENTIAL_FILE',
    'GPG_PASSPHRASE',
    'NODE_OPTIONS',
    'node_options',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
  ])
    assert.equal(code(document({ environment: [name] })), 'environment_name', name);
  assert.equal(code(document({ environment: ['JAVA_HOME', 'java_home'] })), 'invalid_document');
});

test('command paths use the required review scope', () => {
  for (const paths of ['repository', ['backend/', 'shared/'], ['Makefile']])
    assert.equal(code(commands({ ...command, paths })), 'accepted');
  for (const paths of [[], ['../a'], ['a', 'a'], ['b', 'a'], ['/outside'], [''], 'web/', true])
    assert.equal(code(commands({ ...command, paths })), 'invalid_document');
  assert.equal(
    code(
      JSON.stringify({
        schemaVersion: 9,
        evidence: { stack: { adapter: 'command', commands: [{ ...command, paths: ['web/'] }] } },
      }),
    ),
    'invalid_document',
  );
});
