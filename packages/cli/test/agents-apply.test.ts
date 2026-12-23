// `temrax agents apply`: each setup gives a file the reader accepts and the reviewer `review run`
// chooses, no provider gets more than its agent needs, foreign text stays as it is, and a refusal
// writes nothing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig, reviewSettings } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import { chosenBy, example, makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { gitPath, makeHost } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project) => JSON.parse(textOf(project));
async function apply(project: Project, ...options: string[]) {
  const answer = await project.run('agents', 'apply', '--repository', project.folder, ...options);
  assert.equal(answer.exit, EXIT.passed, answer.text);
  return answer.text;
}

test('each setup gives a file Temrax accepts, and the reviewer review run chooses', async (t) => {
  const project = makeProject(t, verifyOnly);
  // The families that write, and the reviewer of each.
  const setups = [
    [['--setup', 'review', '--writers', 'claude'], 'review', { claude: 'gpt-6.1-sol' }],
    [
      ['--setup', 'review-and-qa', '--writers', 'claude,codex,antigravity'],
      'review-and-qa',
      { claude: 'gpt-6.1-sol', gpt: 'claude-opus-5-5', gemini: 'gpt-6.1-sol' },
    ],
    [['--setup', 'verify'], 'verify', {}],
  ] as const;
  for (const [options, setup, reviewers] of setups) {
    await apply(project, ...options);
    const config = resolveConfig({ project: textOf(project) });
    const matrix = describeAgents(config, READY);
    assert.equal(matrix.setup, setup);
    assert.deepEqual(
      matrix.hints.filter(({ level }) => level !== 'info'),
      [],
    );
    assert.equal(matrix.pairings.length, setup === 'verify' ? 0 : 3);
    for (const { agent, author, reviewer, fallback, code } of matrix.pairings) {
      assert.deepEqual([reviewer?.id, fallback?.id, code], chosenBy(config, agent, author));
      const expected: Readonly<Record<string, string>> = reviewers;
      if (author.named) assert.equal(reviewer?.model, expected[author.family]);
      assert.equal(author.named, author.family in reviewers);
    }
  }
  // What only the review needed has left with it.
  assert.deepEqual(fileOf(project), {
    ...verifyOnly,
    schemaVersion: 8,
    router: { route: 'subscription-only' },
  });
});

test('the command writes the file the manual shows, says what it means and leaves no other file', async (t) => {
  const project = makeProject(t, verifyOnly);
  const names = readdirSync(project.folder);
  const text = await apply(project, '--setup', 'review', '--writers', 'claude');
  assert.deepEqual(fileOf(project), example());
  assert.deepEqual(readdirSync(project.folder), names);
  assert.match(text, /Check: OpenAI may receive project data: review, base and candidate\./u);
  assert.match(text, /Not in effect yet\. To bring the file to origin\/trunk:\n {2}git switch/u);

  // Repeated, the command keeps every choice and writes nothing.
  const written = textOf(project);
  assert.match(await apply(project, '--setup', 'review'), /Nothing was written/u);
  assert.equal(textOf(project), written);

  const off = await apply(project, '--setup', 'verify');
  assert.match(off, /Check: Review turns off\./u);
  assert.match(off, /OpenAI no longer receives project data\./u);
});

test('the commands of a first setup bring every file of init to the main branch', async (t) => {
  const project = makeProject(t, verifyOnly);
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', project.folder, ...args], { encoding: 'utf8' });
  rmSync(join(project.folder, 'temrax.config.json'));
  writeFileSync(join(project.folder, 'package.json'), '{}');
  git('add', '--all');
  git('-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', 'commit', '-qm', 'without');
  const init = await project.run('init', '--repository', project.folder);
  assert.equal(init.exit, EXIT.passed, init.text);
  mkdirSync(join(project.folder, '.claude/skills/own'));
  writeFileSync(join(project.folder, '.claude/skills/own/SKILL.md'), 'A skill of the project.\n');

  const text = await apply(project, '--setup', 'review', '--writers', 'claude');
  assert.doesNotMatch(text, /git switch/u);
  const [, files] = / {2}git add (.*)\n {2}git commit -m "Set up Temrax"\n {2}git push/u.exec(
    text,
  )!;
  git('add', ...files!.split(' '));
  assert.equal(
    git('status', '--porcelain', '--untracked-files=all').replace(/^A .*\n/gmu, ''),
    '?? .claude/skills/own/SKILL.md\n',
  );
});

test('once the file is on the main branch the command says it is in effect', async (t) => {
  const project = makeProject(t, example());
  const text = await apply(project, '--setup', 'review');
  assert.match(text, /Nothing was written/u);
  assert.match(text, /It is in effect on origin\/trunk, as last fetched\./u);
});

test('a provider receives no more than its agent needs, and a narrower scope is marked', async (t) => {
  const project = makeProject(t, verifyOnly);
  await apply(project, '--setup', 'review-and-qa', '--writers', 'claude');
  const shares = () => fileOf(project).security.providerData;
  const release = (provider: string, operations: string[], sides: string[]) => ({
    provider,
    operations,
    sides,
    attachments: false,
  });
  const openai = release('openai', ['review'], ['base', 'candidate']);
  assert.deepEqual(shares(), [openai, release('anthropic', ['qa'], ['base'])]);
  await apply(project, '--setup', 'review-and-qa', '--writers', 'claude,codex');
  assert.deepEqual(shares(), [
    openai,
    release('anthropic', ['qa', 'review'], ['base', 'candidate']),
  ]);
  await apply(
    project,
    ...['--setup', 'review-and-qa', '--writers', 'claude', '--reviewers', 'gpt-6.1-sol:xhigh'],
  );
  assert.deepEqual(shares(), [openai, release('anthropic', ['qa'], ['base'])]);

  const narrow = await apply(project, '--setup', 'review', '--scope', 'src/,docs/a.md');
  assert.match(narrow, /Check: The QA plan turns off\./u);
  assert.match(
    narrow,
    /Check: Review turns off for every change outside docs\/a\.md, src\/, temrax/u,
  );
  assert.deepEqual(fileOf(project).review.required[0].paths, [
    'docs/a.md',
    'src/',
    'temrax.config.json',
  ]);
  assert.deepEqual(shares(), [openai]);
});

test('a change can be reviewed again after its correction, unless the project says otherwise', async (t) => {
  const rounds = (project: Project) =>
    reviewSettings(resolveConfig({ project: textOf(project) })).rounds;
  const fresh = makeProject(t, verifyOnly);
  assert.equal(rounds(fresh), 2);
  const on = await apply(fresh, '--setup', 'review', '--writers', 'claude');
  assert.equal(rounds(fresh), 4);
  assert.match(on, /A change may be reviewed 4 times, corrections included\./u);
  await apply(fresh, '--setup', 'verify');
  assert.equal(fileOf(fresh).review, undefined);

  // The number of the project stays, on the way in and on the way out.
  const own = makeProject(t, { ...verifyOnly, review: { rounds: 2 } });
  const text = await apply(own, '--setup', 'review', '--writers', 'claude');
  assert.equal(rounds(own), 2);
  assert.doesNotMatch(text, /may be reviewed/u);
  await apply(own, '--setup', 'verify');
  assert.deepEqual(fileOf(own).review, { rounds: 2 });
});

test('a short time limit is raised openly, and a model without a price keeps the budget stop', async (t) => {
  const router = { timeoutMs: 300_000, maxBudgetUsd: 5 };
  const project = makeProject(t, { ...verifyOnly, router });
  const text = await apply(
    project,
    ...['--setup', 'review', '--writers', 'claude', '--pay', 'api'],
    ...['--reviewers', 'gpt-example:xhigh'],
  );
  assert.match(text, /A job may take 30 minutes instead of 5\./u);
  assert.match(text, /No price is known for gpt-example\. Its cost is unknown, not zero\./u);
  const file = fileOf(project);
  assert.deepEqual([file.router.timeoutMs, file.router.maxBudgetUsd], [1_800_000, 5]);
  assert.deepEqual(file.credentials.names, [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }]);
});

test('a review over an API key gets a budget, since without one it would never start', async (t) => {
  const project = makeProject(t, verifyOnly);
  const setup = ['--setup', 'review', '--writers', 'claude'];
  const byKey = await apply(project, ...setup, '--pay', 'api');
  assert.equal(fileOf(project).router.maxBudgetUsd, 10);
  assert.match(byKey, /Check: Each job over an API key may cost up to 10 USD\./u);
  assert.match(byKey, /at most 30 minutes, and over an API key 10 USD, then it stops\./u);

  // On the subscription no budget counts. One the project set itself is never changed.
  project.write(verifyOnly);
  assert.doesNotMatch(await apply(project, ...setup), /USD/u);
  assert.equal(fileOf(project).router.maxBudgetUsd, undefined);
  project.write({ ...verifyOnly, router: { maxBudgetUsd: 3 } });
  await apply(project, ...setup, '--pay', 'api');
  assert.equal(fileOf(project).router.maxBudgetUsd, 3);

  const none = { ...verifyOnly, router: { maxBudgetUsd: 0 } };
  project.write(none);
  const refused = await project.run(
    ...['agents', 'apply', '--repository', project.folder],
    ...[...setup, '--pay', 'api'],
  );
  assert.equal(refused.exit, EXIT.refused);
  assert.match(refused.text, /budget_exceeded/u);
  assert.deepEqual(fileOf(project), none);
});

test('text the command has no part in stays byte for byte', async (t) => {
  const project = makeProject(t, verifyOnly);
  const foreign = [
    '"execution":   { "slots": {"load": 3,\r\n\t\t"lanes": 1} }',
    '{ "role": "work-codex",   "profiles": ["worker"] }',
    '{"id": "worker", "provider": "openai", "family": "gpt",  "model": "gpt-6.3-astra", "effort": "high"}',
  ];
  const [slots, assignment, worker] = foreign;
  const start = [
    '{',
    '\t"schemaVersion": 7,',
    `\t${slots},`,
    '',
    '\t"router": {',
    `\t\t"assignments": [`,
    `\t\t\t${assignment}`,
    '\t\t]',
    '\t},',
    `\t"models": [`,
    `\t\t${worker}`,
    `\t],`,
    '\t"work": { "roles": ["work-codex"] },',
    `\t"operation": {"mode":"single-user"}`,
    '}',
    '',
  ].join('\r\n');
  writeFileSync(join(project.folder, 'temrax.config.json'), start);
  await apply(project, '--setup', 'review', '--writers', 'claude');
  const written = textOf(project);
  for (const text of foreign) assert.ok(written.includes(text), text);
  assert.ok(written.startsWith(start.slice(0, start.indexOf('\t\t]') - 2)));
  assert.doesNotMatch(written, /[^\r]\n/u);
  assert.deepEqual(fileOf(project).router.assignments, [
    { role: 'work-codex', profiles: ['worker'] },
    { role: 'review', profiles: ['openai-review'] },
  ]);
});

test('the image checker joins any setup, says where pictures go, and leaves with its release', async (t) => {
  const project = makeProject(t, verifyOnly);
  const openai = { provider: 'openai', operations: ['review'], sides: ['base'], attachments: true };
  const checker = { provider: 'openai', family: 'gpt', model: 'gpt-6.1-terra', effort: 'max' };
  const on = await apply(project, '--setup', 'verify', '--image', 'on');
  assert.deepEqual(fileOf(project), {
    ...verifyOnly,
    router: {
      assignments: [{ role: 'image', profiles: ['openai-image'] }],
      route: 'subscription-only',
    },
    models: [{ id: 'openai-image', ...checker }],
    security: { providerData: [openai] },
    review: { familyPolicy: [{ role: 'image', policy: 'any' }] },
  });
  assert.match(on, /Check: The pictures you check go to OpenAI\. Temrax cannot hide anything/u);
  assert.match(on, /only when you run temrax image check\./u);
  assert.match(on, /\n {2}image +gpt-6\.1-terra:max +checks pictures, when you start it /u);
  // Nobody reviews a change by it.
  assert.doesNotMatch(on, /Written by/u);

  // Beside a review OpenAI also gets the change. Without the checker it gets no picture any more.
  await apply(project, '--setup', 'review', '--writers', 'claude');
  const [beside] = fileOf(project).security.providerData;
  assert.deepEqual(beside, { ...openai, sides: ['base', 'candidate'] });
  // The reader learns that every attachment ends while the file is still the old one.
  const old = textOf(project);
  const said: [string, string][] = [];
  const host = { ...project.host, write: (line: string) => said.push([line, textOf(project)]) };
  const off = ['--repository', project.folder, '--setup', 'review', '--image', 'off'];
  assert.equal(await run(['agents', 'apply', ...off], host), EXIT.passed);
  const [[first, then], [second, now]] = said as [[string, string], [string, string]];
  assert.match(
    first,
    /^Check: OpenAI will receive no pictures any more\. The release counts for every attachment to OpenAI, not for this agent alone\. All of them end\.$/u,
  );
  assert.equal(then, old);
  assert.match(second, /The image checker turns off\./u);
  assert.notEqual(now, old);
  assert.deepEqual(fileOf(project), example());

  // Alone it takes every trace with it.
  project.write(verifyOnly);
  await apply(project, '--setup', 'verify', '--image', 'on', '--pay', 'api');
  assert.equal(fileOf(project).router.maxBudgetUsd, 10);
  await apply(project, '--setup', 'verify', '--image', 'off');
  const { models, security, review, router } = fileOf(project);
  assert.deepEqual([models, security, review], [undefined, undefined, undefined]);
  assert.equal(router.assignments, undefined);
});

test('a setup leaves the agents of the clients and their profiles alone', async (t) => {
  const file = example();
  file.schemaVersion = 10;
  file.agents = [{ agent: 'runner', client: 'codex', profiles: ['openai-review'] }];
  const project = makeProject(t, file);
  await apply(project, '--setup', 'verify');
  const { agents, models, router } = fileOf(project);
  assert.deepEqual(agents, file.agents);
  assert.deepEqual(
    models.map(({ id }: { id: string }) => id),
    ['openai-review'],
  );
  assert.equal(router.assignments, undefined);
});

test('the help of each command that writes names its options, and asks for no project', async (t) => {
  const { host, lines } = makeHost(t);
  for (const flag of ['--help', '-h']) {
    assert.equal(await run(['agents', 'apply', flag], host), EXIT.passed);
    const text = lines.at(-1)!;
    assert.match(text, /^temrax agents apply --setup /u);
    for (const option of ['--writers', '--reviewers', '--qa', '--scope', '--pay', '--expect'])
      assert.ok(text.includes(option), option);
    assert.equal(await run(['agents', 'review', flag], host), EXIT.passed);
    assert.match(lines.at(-1)!, /^temrax agents review --written-by .*--by .*\n.*--second /u);
  }
});

test('a refusal names its code and writes nothing', async (t) => {
  const project = makeProject(t, verifyOnly);
  const start = textOf(project);
  const names = readdirSync(project.folder);
  const refusals = {
    missing_option: [[], ['--setup', 'review']],
    invalid_option: [
      ['--setup', 'verify', '--image', 'claude-opus-5-5:high'],
      ['--setup', 'verify', '--image', 'gpt-6.1-terra:extreme'],
      ['--setup', 'verify', '--image', 'off', '--pay', 'api'],
      ['--setup', 'everything'],
      ['--setup', 'verify', '--pay', 'api'],
      ['--setup', 'review', '--writers', 'claude,nobody'],
      ['--setup', 'review', '--writers', 'claude', '--reviewers', 'gpt-6.1-sol'],
      ['--setup', 'review', '--writers', 'claude', '--reviewers', 'gpt-6.1-sol:extreme'],
      ['--setup', 'review', '--writers', 'claude', '--reviewers', 'nameless:high'],
      ['--setup', 'review', '--writers', 'claude', '--scope', '../other/'],
      ['--setup', 'review', '--writers', 'claude', '--scope', 'src/**'],
      ['--setup', 'review-and-qa', '--writers', 'claude', '--qa', 'gpt-6.1-sol:high'],
      ['--setup', 'review', '--writers', 'claude', '--expect', 'latest'],
    ],
    no_eligible_profile: [
      ['--setup', 'review', '--writers', 'claude', '--reviewers', 'claude-opus-5-5:high'],
      ['--setup', 'review', '--writers', 'claude,codex', '--reviewers', 'gpt-6.1-sol:xhigh'],
    ],
    config_changed: [['--setup', 'review', '--writers', 'claude', '--expect', '000000000000']],
  };
  for (const [code, calls] of Object.entries(refusals))
    for (const options of calls) {
      const answer = await project.run(
        'agents',
        'apply',
        '--repository',
        project.folder,
        ...options,
      );
      assert.equal(answer.exit, EXIT.refused, options.join(' '));
      assert.equal(JSON.parse(answer.text).refusal, code, options.join(' '));
      assert.equal(textOf(project), start);
    }
  assert.deepEqual(readdirSync(project.folder), names);

  // The fingerprint of the present file is the one `temrax agents` reports.
  const { workingFolder } = JSON.parse((await project.show({}, '--json')).text);
  await apply(
    project,
    ...['--setup', 'review', '--writers', 'claude', '--expect', workingFolder.fingerprint],
  );
  assert.notEqual(textOf(project), start);
});

test('a file with more agents than a setup knows is left to its owner', async (t) => {
  const file = example();
  file.review.second = { role: 'second-review', tags: ['security'] };
  const project = makeProject(t, file);
  const start = textOf(project);
  const answer = await project.run(
    ...['agents', 'apply', '--repository', project.folder, '--setup', 'verify'],
  );
  assert.equal(JSON.parse(answer.text).refusal, 'agents_unsupported');
  assert.equal(textOf(project), start);
});
