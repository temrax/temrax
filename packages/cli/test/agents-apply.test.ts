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
  // A preset whose test command needs a file of its own.
  writeFileSync(
    join(project.folder, 'CMakeLists.txt'),
    'project(toy)\nenable_testing()\nadd_test(NAME toy COMMAND toy)\n',
  );
  git('add', '--all');
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'e@example.invalid');
  git('commit', '-qm', 'without');
  const init = await project.run('init', '--repository', project.folder);
  assert.equal(init.exit, EXIT.passed, init.text);
  mkdirSync(join(project.folder, '.claude/skills/own'));
  writeFileSync(join(project.folder, '.claude/skills/own/SKILL.md'), 'A skill of the project.\n');
  // Somebody has staged a file that is none of the setup's.
  writeFileSync(join(project.folder, 'notes.txt'), 'Not ready.\n');
  git('add', 'notes.txt');

  const text = await apply(project, '--setup', 'review', '--writers', 'claude');
  assert.doesNotMatch(text, /git switch/u);
  const [, files, committed] =
    / {2}git add (.*)\n {2}git commit -m "Set up Temrax" (.*)\n {2}git push/u.exec(text)!;
  assert.equal(committed, files);
  git('add', ...files!.split(' '));
  git('commit', '--quiet', '--message', 'Set up Temrax', ...committed!.split(' '));
  assert.equal(
    git('status', '--porcelain', '--untracked-files=all'),
    'A  notes.txt\n?? .claude/skills/own/SKILL.md\n',
  );
  const { changed } = JSON.parse(init.text) as { changed: string[] };
  const inCommit = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n');
  assert.ok(changed.includes('.cmake/temrax-ctest.cmake'), init.text);
  assert.deepEqual(inCommit.toSorted(), changed.toSorted());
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

  mkdirSync(join(project.folder, 'docs'));
  writeFileSync(join(project.folder, 'docs/a.md'), 'A\n');
  const narrow = await apply(project, '--setup', 'review', '--scope', 'src,docs/a.md');
  // A folder that comes later is covered from its first file on.
  assert.match(narrow, /Check: The project has no src\/ yet\./u);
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

  // Each of the two has its own paths, and keeps them.
  const both = fileOf(project);
  both.schemaVersion = 8;
  await apply(project, '--setup', 'review-and-qa');
  const wide = fileOf(project);
  wide.qa.required[0].paths = 'repository';
  project.write(wide);
  assert.match(await apply(project, '--setup', 'review-and-qa'), /Nothing was written/u);
  assert.equal(fileOf(project).qa.required[0].paths, 'repository');
  assert.match(
    await apply(project, '--setup', 'review-and-qa', '--scope', 'docs/a.md'),
    /Check: Review turns off for src\/\.\n {2}Check: The QA plan turns off for every change outside docs\/a\.md, temrax/u,
  );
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

test('a short time limit is raised openly, and a model without a price reviews on the subscription only', async (t) => {
  const router = { timeoutMs: 300_000, maxBudgetUsd: 5 };
  const project = makeProject(t, { ...verifyOnly, router });
  const setup = ['--setup', 'review', '--writers', 'claude', '--reviewers', 'gpt-example:xhigh'];
  const text = await apply(project, ...setup);
  assert.match(text, /A job may take 30 minutes instead of 5\./u);
  assert.match(text, /No price is known for gpt-example\. Its cost is unknown, not zero\./u);
  const file = fileOf(project);
  assert.deepEqual([file.router.timeoutMs, file.router.maxBudgetUsd], [1_800_000, 5]);
  assert.equal(file.credentials, undefined);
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
  assert.deepEqual(fileOf(project).credentials.names, [
    { provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
  ]);
  // Who changes from the subscription to a key reads what a review may cost now.
  await apply(project, ...setup, '--pay', 'subscription');
  assert.match(
    await apply(project, ...setup, '--pay', 'api'),
    /Check: Each job over an API key may cost up to 3 USD\./u,
  );
  assert.doesNotMatch(await apply(project, ...setup), /Check: Each job/u);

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
      assignments: [{ role: 'image-checker', profiles: ['openai-image'] }],
      route: 'subscription-only',
    },
    models: [{ id: 'openai-image', ...checker }],
    security: { providerData: [openai] },
    review: { familyPolicy: [{ role: 'image-checker', policy: 'any' }] },
  });
  assert.match(on, /Check: The pictures you check go to OpenAI\. Temrax cannot hide anything/u);
  assert.match(on, /not for this agent alone\./u);
  assert.match(on, /only when you run temrax image check\./u);
  assert.match(on, /\n {2}image-checker +gpt-6\.1-terra:max +checks pictures, when you start it /u);
  // Nobody reviews a change by it.
  assert.doesNotMatch(on, /Written by/u);

  // Beside a review OpenAI also gets the change. Without the checker it gets no picture any more.
  await apply(project, '--setup', 'review', '--writers', 'claude');
  const [beside] = fileOf(project).security.providerData;
  assert.deepEqual(beside, { ...openai, sides: ['base', 'candidate'] });
  const off = await apply(project, '--setup', 'review', '--image', 'off');
  assert.match(off, /The image checker turns off\./u);
  assert.match(off, /OpenAI no longer receives pictures\./u);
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
    for (const option of [
      '--writers',
      '--reviewers',
      '--qa',
      '--image',
      '--scope',
      '--pay',
      '--expect',
    ])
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
    // Reviewers that never start would leave every change waiting.
    unsupported_profile: [
      ['--setup', 'review', '--writers', 'claude', '--reviewers', 'gemini-9-nova:high'],
      // Also when only one of two writers would wait.
      [
        ...['--setup', 'review', '--writers', 'claude,codex'],
        ...['--reviewers', 'gpt-6.1-sol:xhigh,gemini-9-nova:high'],
      ],
    ],
    budget_exceeded: [
      [
        ...['--setup', 'review', '--writers', 'claude'],
        ...['--reviewers', 'gpt-example:high', '--pay', 'api'],
      ],
    ],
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
  const project = makeProject(t, example());
  const twice = (one: string, other: string) => ({
    required: [one, other].map((role) => ({ role, paths: 'repository' })),
  });
  for (const more of [
    { review: { second: { role: 'second-review', tags: ['security'] } } },
    { review: twice('review', 'extra') },
    { schemaVersion: 8, qa: twice('plan', 'extra') },
  ]) {
    const file = example();
    file.router.assignments.push(
      ...['extra', 'plan'].map((role) => ({ role, profiles: ['openai-review'] })),
    );
    project.write({ ...file, ...more, review: { ...file.review, ...more.review } });
    const start = textOf(project);
    const answer = await project.run(
      ...['agents', 'apply', '--repository', project.folder, '--setup', 'verify'],
    );
    assert.equal(JSON.parse(answer.text).refusal, 'agents_unsupported', JSON.stringify(more));
    assert.equal(textOf(project), start);
  }
});
