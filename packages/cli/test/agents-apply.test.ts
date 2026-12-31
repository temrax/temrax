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
import {
  applyTemplate,
  IMAGE_CHECKER,
  routeAfter,
  type ConfigFile,
} from '../src/agents/template.ts';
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
      ['--setup', 'review-and-qa', '--writers', 'claude'],
      'review-and-qa',
      { claude: 'gpt-6.1-sol' },
    ],
    [
      ['--setup', 'review-and-qa', '--writers', 'claude,codex,antigravity'],
      'review-and-qa',
      { claude: 'gpt-6.1-sol', gpt: 'claude-opus-5-6', gemini: 'gpt-6.1-sol' },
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
    // Read from the file alone: each writer has a reviewer of another family in the list.
    const { models = [], router } = fileOf(project);
    const [list] = router.assignments ?? [];
    for (const writer of Object.keys(reviewers))
      assert.ok(
        models.some(
          ({ id, family }: { id: string; family: string }) =>
            list.role === 'review' && list.profiles.includes(id) && family !== writer,
        ),
        writer,
      );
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
  assert.match(
    text,
    /Not in effect yet\. To bring the file to origin\/trunk, in the top folder of the project:\n {2}git switch/u,
  );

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
  // Somebody uses Gemini CLI, so init adds its line to this file.
  writeFileSync(join(project.folder, 'GEMINI.md'), '# Rules\n');
  git('add', '--all');
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'e@example.invalid');
  git('commit', '-qm', 'without');
  const init = await project.run('init', '--repository', project.folder);
  assert.equal(init.exit, EXIT.passed, init.text);
  // One skill of the project has a name like those of init.
  const own = ['.claude/skills/own', '.claude/skills/temrax-team', '.agents/skills/temrax-team'];
  for (const skill of own) {
    mkdirSync(join(project.folder, skill));
    writeFileSync(join(project.folder, skill, 'SKILL.md'), 'A skill of the project.\n');
  }
  // Somebody has staged files that are none of the setup's, one of them beside a file of init.
  const staged = ['.agents/skills/temrax-spec/draft.txt', 'notes.txt'];
  for (const name of staged) writeFileSync(join(project.folder, name), 'Not ready.\n');
  git('add', ...staged);

  const text = await apply(project, '--setup', 'review', '--writers', 'claude');
  assert.doesNotMatch(text, /git switch/u);
  const waiting =
    /\nIn the working folder, not in effect \([0-9a-f]{12}\):\n {2}Review before merge\.\n/u;
  assert.match((await project.show()).text, waiting);
  const [, files, committed] =
    / {2}git add (.*)\n {2}git commit -m "Set up Temrax" (.*)\n {2}git push/u.exec(text)!;
  assert.equal(committed, files);
  git('add', ...files!.split(' '));
  git('commit', '--quiet', '--message', 'Set up Temrax', ...committed!.split(' '));
  assert.equal(
    git('status', '--porcelain', '--untracked-files=all'),
    [
      ...staged.map((name) => `A  ${name}`),
      ...own.toSorted().map((skill) => `?? ${skill}/SKILL.md`),
      '',
    ].join('\n'),
  );
  const { changed } = JSON.parse(init.text) as { changed: string[] };
  const inCommit = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n');
  for (const name of ['.cmake/temrax-ctest.cmake', 'GEMINI.md'])
    assert.ok(changed.includes(name), init.text);
  assert.deepEqual(inCommit.toSorted(), changed.toSorted());

  // The last command, in a clone that knows its branch there.
  git('branch', '--quiet', '--set-upstream-to', 'origin/trunk');
  git('push', '--quiet');
  assert.match(
    (await project.show()).text,
    /In effect on origin\/trunk [^\n]*\n {2}Review before merge\.\n[\s\S]*In the working folder \([0-9a-f]{12}\): the same\./u,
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

test('the value of a key reaches neither the file nor the output of a command that writes', async (t) => {
  const project = makeProject(t, verifyOnly);
  const secrets = ['OPENAI', 'GOOGLE'].map((name) => [
    `TEMRAX_${name}_API_KEY`,
    `marker-${name.toLowerCase()}-never-real`,
  ]);
  const [inShell, inFile] = secrets as [[string, string], [string, string]];
  writeFileSync(join(project.home, '.temrax', 'keys.env'), `${inFile.join('=')}\n`);
  const host = {
    ...project.host,
    environment: { ...project.host.environment, [inShell[0]]: inShell[1] },
  };
  const before = project.lines.length;
  for (const argv of [
    ['apply', '--setup', 'review', '--writers', 'claude,codex', '--pay', 'api'],
    ['review', '--written-by', 'anthropic', '--by', 'google', '--second', 'openai'],
  ])
    assert.equal(
      await run(['agents', ...argv, '--repository', project.folder], host),
      EXIT.passed,
      project.lines.at(-1),
    );
  const said = [...project.lines.slice(before), textOf(project)].join('\n');
  assert.doesNotMatch(said, /never-real/u);
  for (const [name] of secrets) assert.ok(textOf(project).includes(name!), name);
});

test('of several models for the QA plans only the first gets what a job needs', async (t) => {
  const planners = (file: ReturnType<typeof example>) => {
    file.schemaVersion = 10;
    file.models.push(
      { ...file.models[1], id: 'fable', model: 'claude-fable-5-2' },
      { id: 'neon', provider: 'google', family: 'gemini', model: 'gemini-4-neon', effort: 'xhigh' },
    );
    file.models[0].effort = 'high';
    file.router.timeoutMs = 300_000;
    file.router.assignments.push({ role: 'qa-engineer', profiles: ['fable', 'neon'] });
    return file;
  };
  const project = makeProject(t, planners(example()));
  const text = await apply(project, '--setup', 'review-and-qa', '--pay', 'api');
  const releases = () =>
    (fileOf(project).security?.providerData ?? []).map(
      ({ provider, operations, sides }: { [name: string]: string[] }) =>
        `${provider}: ${operations!.join('+')} of ${sides!.join('+')}`,
    );
  const names = ({ provider }: { provider: string }) => provider;
  const review = 'openai: review of base+candidate';
  assert.deepEqual(releases(), [review, 'anthropic: qa of base']);
  assert.deepEqual(fileOf(project).credentials.names.map(names), ['openai', 'anthropic']);
  assert.equal(fileOf(project).router.timeoutMs, 300_000);
  assert.doesNotMatch(text, /Google +(?:qa|may)/u);
  // The list itself stays as the project wrote it.
  assert.deepEqual(fileOf(project).router.assignments[1].profiles, ['fable', 'neon']);

  // What the project has released itself stays with the list, and leaves with it.
  const own = planners(example());
  own.security.providerData.push({
    ...own.security.providerData[0],
    ...{ provider: 'google', operations: ['qa'], sides: ['base'] },
  });
  project.write(own);
  await apply(project, '--setup', 'review-and-qa');
  assert.deepEqual(releases(), [review, 'google: qa of base', 'anthropic: qa of base']);
  await apply(project, '--setup', 'review');
  assert.deepEqual(releases(), [review]);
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
  const own = makeProject(t, { ...verifyOnly, review: { rounds: 7 } });
  const text = await apply(own, '--setup', 'review', '--writers', 'claude');
  assert.equal(rounds(own), 7);
  assert.doesNotMatch(text, /may be reviewed/u);
  await apply(own, '--setup', 'verify');
  assert.deepEqual(fileOf(own).review, { rounds: 7 });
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

test('an image setup checks the route the written file will use', async (t) => {
  const { models, review, router } = example();
  // Full 64-combination decision matrix via `resolveConfig`, `routeAfter`, and `applyTemplate`.
  for (const route of [undefined, 'api-first', 'subscription-first', 'subscription-only']) {
    for (const assigned of [true, false]) {
      for (const required of [false, true]) {
        for (const maxBudgetUsd of [0, 10]) {
          for (const budgetPolicy of ['stop', 'warn']) {
            const row = JSON.stringify({ route, assigned, required, maxBudgetUsd, budgetPolicy });
            const input = {
              ...verifyOnly,
              schemaVersion: 10,
              models,
              review: required ? review : undefined,
              router: {
                route,
                assignments: assigned ? router.assignments : undefined,
                maxBudgetUsd,
                budgetPolicy,
              },
            };
            if (route === 'subscription-first') {
              assert.throws(() => resolveConfig({ project: JSON.stringify(input) }), row);
              continue;
            }
            resolveConfig({ project: JSON.stringify(input) });
            const expected = route ?? (assigned ? 'api-first' : 'subscription-only');
            const afterRoute = routeAfter(input as unknown as ConfigFile, {
              setup: 'verify',
              pay: undefined,
            });
            assert.equal(
              afterRoute.payment,
              expected === 'subscription-only' ? 'subscription' : 'api',
              row,
            );
            if (expected === 'api-first' && maxBudgetUsd === 0) continue;
            const next = applyTemplate(input as unknown as ConfigFile, {
              setup: 'verify',
              writers: [],
              image: IMAGE_CHECKER,
            });
            const written = resolveConfig({ project: JSON.stringify(next) });
            assert.equal(written.router.route, expected, row);
            assert.equal(written.router.maxBudgetUsd, maxBudgetUsd, row);
          }
        }
      }
    }
  }

  // Whole CLI boundary check covering every branch of `apply.ts` (`accepted`, `routeAfter`,
  // `payment === 'api' && maxBudgetUsd === 0 && checksPictures`, explicit route, and passing write).
  const project = makeProject(t, verifyOnly);
  const args = [
    'agents',
    'apply',
    '--repository',
    project.folder,
    '--setup',
    'verify',
    '--image',
    'on',
  ];
  for (const [route, assigned, required, maxBudgetUsd, budgetPolicy, refusal, expected] of [
    ['subscription-first', false, false, 10, 'warn', 'config_refused', null],
    [undefined, true, false, 0, 'warn', 'budget_exceeded', null],
    [undefined, true, true, 0, 'warn', 'budget_exceeded', null],
    [undefined, false, true, 0, 'stop', null, 'subscription-only'],
    ['subscription-only', true, false, 0, 'stop', null, 'subscription-only'],
    [undefined, true, false, 10, 'stop', null, 'api-first'],
    ['api-first', false, false, 10, 'warn', null, 'api-first'],
  ] as const) {
    project.write({
      ...verifyOnly,
      schemaVersion: 10,
      models,
      review: required ? review : undefined,
      router: {
        route,
        assignments: assigned ? router.assignments : undefined,
        maxBudgetUsd,
        budgetPolicy,
      },
    });
    const before = textOf(project);
    const answer = await project.run(...args);
    if (refusal) {
      assert.equal(answer.exit, EXIT.refused, refusal);
      assert.equal(JSON.parse(answer.text).refusal, refusal, answer.text);
      assert.equal(textOf(project), before, refusal);
    } else {
      assert.equal(answer.exit, EXIT.passed, answer.text);
      const written = resolveConfig({ project: textOf(project) });
      assert.equal(written.router.route, expected);
      assert.equal(written.router.maxBudgetUsd, maxBudgetUsd);
    }
  }
});

for (const budgetPolicy of ['stop', 'warn']) {
  test(`agents apply refuses an inherited API route at zero with ${budgetPolicy}`, async (t) => {
    const project = makeProject(t, {
      ...verifyOnly,
      schemaVersion: 10,
      router: { route: 'api-first', maxBudgetUsd: 0, budgetPolicy },
    });
    const setup = ['--setup', 'review', '--writers', 'claude'];
    const before = textOf(project);
    const answer = await project.run('agents', 'apply', '--repository', project.folder, ...setup);
    assert.equal(answer.exit, EXIT.refused);
    const refusal = JSON.parse(answer.text);
    assert.equal(refusal.refusal, 'budget_exceeded', answer.text);
    assert.match(refusal.message, /router\.maxBudgetUsd/u);
    assert.equal(textOf(project), before);

    const image = ['--setup', 'verify', '--image'];
    const enable = await project.run(
      'agents',
      'apply',
      '--repository',
      project.folder,
      ...image,
      'on',
    );
    assert.equal(JSON.parse(enable.text).refusal, 'budget_exceeded');
    assert.equal(textOf(project), before);
    await apply(project, ...image, 'off');
    assert.equal(fileOf(project).router.maxBudgetUsd, 0);

    await apply(project, ...setup, '--pay', 'subscription');
    assert.equal(fileOf(project).router.route, 'subscription-only');
    assert.equal(fileOf(project).router.maxBudgetUsd, 0);
  });
}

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
  project.write({ ...verifyOnly, router: { maxBudgetUsd: 25 } });
  const spent = await apply(project, ...setup, '--pay', 'api');
  assert.match(spent, /Check: Each job over an API key may cost up to 25 USD\./u);
  assert.equal(fileOf(project).router.maxBudgetUsd, 25);
  assert.deepEqual(fileOf(project).credentials.names, [
    { provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
  ]);
  // Who changes from the subscription to a key reads what a review may cost now.
  await apply(project, ...setup, '--pay', 'subscription');
  assert.match(
    await apply(project, ...setup, '--pay', 'api'),
    /Check: Each job over an API key may cost up to 25 USD\./u,
  );
  assert.doesNotMatch(await apply(project, ...setup), /Check: Each job/u);

  const none = { ...verifyOnly, router: { maxBudgetUsd: 0 } };
  project.write(none);
  const before = textOf(project);
  const refused = await project.run(
    ...['agents', 'apply', '--repository', project.folder],
    ...[...setup, '--pay', 'api'],
  );
  assert.equal(refused.exit, EXIT.refused);
  assert.match(refused.text, /budget_exceeded/u);
  assert.equal(textOf(project), before);
  // On the subscription the same budget stops nothing.
  await apply(project, ...setup, '--pay', 'subscription');
  assert.equal(fileOf(project).router.maxBudgetUsd, 0);
});

test('text the command has no part in stays byte for byte', async (t) => {
  const project = makeProject(t, verifyOnly);
  const foreign = [
    '"execution":   { "slots": {"load": 3,\r\n\t\t"lanes": 1} }',
    '{ "role": "work-codex",   "profiles": ["worker"] }',
    '{"id": "worker", "provider": "openai", "family": "gpt",  "model": "gpt-6.3-astra", "effort": "high"}',
    '\t"work": { "roles": ["work-codex"] },\r\n',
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

  // Alone it takes every trace with it, and without an OpenAI key it writes with one clear hint (no error).
  project.write(verifyOnly);
  const apiNoKey = await apply(project, '--setup', 'verify', '--image', 'on', '--pay', 'api');
  assert.equal(fileOf(project).router.maxBudgetUsd, 10);
  assert.match(
    apiNoKey,
    /Check: The key TEMRAX_OPENAI_API_KEY is not set on this computer\. Here image-checker cannot use gpt-6\.1-terra:max\. \(key_missing\)/u,
  );
  // A14: custom OpenAI model:effort works cleanly as well.
  await apply(project, '--setup', 'verify', '--image', 'gpt-6.1-sol:high');
  assert.equal(fileOf(project).models[0].model, 'gpt-6.1-sol');
  assert.equal(fileOf(project).models[0].effort, 'high');
  await apply(project, '--setup', 'verify', '--image', 'off');
  const { models, security, review, router } = fileOf(project);
  assert.deepEqual([models, security, review], [undefined, undefined, undefined]);
  assert.equal(router.assignments, undefined);
});

test('a setup leaves the agents of the clients and their profiles alone', async (t) => {
  const file = example();
  file.schemaVersion = 10;
  file.agents = [
    { agent: 'runner', client: 'codex', profiles: ['openai-review'] },
    { agent: 'helper', client: 'claude-code', callerModel: true, profiles: ['small', 'large'] },
  ];
  for (const id of ['small', 'large']) file.models.push({ ...file.models[1], id, effort: 'low' });
  const project = makeProject(t, file);
  /** The lines of the section and of the profiles that only its agents use. */
  const partsOf = (text: string) => [
    /\n {2}"agents": \[[\s\S]*?\n {2}\]/u.exec(text)?.[0],
    ...['small', 'large'].map(
      (id) => new RegExp(`\\{\\s+"id": "${id}"[^}]*\\}`, 'u').exec(text)?.[0],
    ),
  ];
  const parts = partsOf(textOf(project));
  assert.ok(parts.every((part) => part !== undefined));
  for (const setup of ['review-and-qa', 'review', 'verify']) {
    await apply(project, '--setup', setup);
    assert.deepEqual(partsOf(textOf(project)), parts, setup);
  }
  const { agents, models, router } = fileOf(project);
  assert.deepEqual(agents, file.agents);
  assert.deepEqual(
    models.map(({ id }: { id: string }) => id),
    ['openai-review', 'small', 'large'],
  );
  assert.equal(router.assignments, undefined);
});

test('the help of each command that writes names its options, and asks for no project', async (t) => {
  const { host, lines } = makeHost(t);
  const place = ['--expect', '--repository', '--git'];
  const own = {
    apply: ['--setup', '--writers', '--reviewers', '--qa', '--image', '--scope', '--pay', ...place],
    review: ['--written-by', '--by', '--second', ...place],
  };
  for (const flag of ['--help', '-h'])
    for (const [command, options] of Object.entries(own)) {
      assert.equal(await run(['agents', command, flag], host), EXIT.passed);
      const text = lines.at(-1)!;
      assert.ok(text.startsWith(`temrax agents ${command} ${options[0]} `), text);
      for (const option of options) assert.ok(text.includes(`${option} `), option);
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
      ['--setup', 'verify', '--colour', 'red'],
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
    assert.equal(answer.exit, EXIT.refused);
    assert.equal(JSON.parse(answer.text).refusal, 'agents_unsupported', JSON.stringify(more));
    assert.equal(textOf(project), start);
  }
});

test('V1.340: new setup suggests claude-opus-5-6 while an existing claude-opus-5-5 file stays untouched', async (t) => {
  // Counterpart: a new setup suggests claude-opus-5-6:high for Anthropic review and author profiles.
  const fresh = makeProject(t, verifyOnly);
  await apply(fresh, '--setup', 'review', '--writers', 'claude,codex');
  const freshConfig = resolveConfig({ project: textOf(fresh) });
  const freshMatrix = describeAgents(freshConfig, READY);
  assert.deepEqual(
    freshMatrix.hints.filter(({ level }) => level !== 'info'),
    [],
  );
  const codexPairing = freshMatrix.pairings.find(({ author }) => author.family === 'gpt');
  assert.equal(codexPairing?.reviewer?.model, 'claude-opus-5-6');
  assert.equal(codexPairing?.reviewer?.effort, 'high');
  const claudeAuthor = freshConfig.models.find(({ id }) => id === 'claude-author');
  assert.equal(claudeAuthor?.model, 'claude-opus-5-6');
  assert.equal(claudeAuthor?.effort, 'high');

  // Red case: an existing configuration with claude-opus-5-5 is never rewritten and raises no complaint.
  const existing = makeProject(t, verifyOnly);
  await apply(
    existing,
    '--setup',
    'review',
    '--writers',
    'claude,codex',
    '--reviewers',
    'gpt-6.1-sol:xhigh,claude-opus-5-5:high',
  );
  const legacyFile = fileOf(existing);
  legacyFile.models = legacyFile.models.map((profile: { id: string; model: string }) =>
    profile.id === 'claude-author' ? { ...profile, model: 'claude-opus-5-5' } : profile,
  );
  existing.write(legacyFile);
  const before = textOf(existing);

  const shown = await existing.show();
  assert.equal(shown.exit, EXIT.passed, shown.text);
  assert.match(shown.text, /claude-opus-5-5:high/u);
  const legacyMatrix = describeAgents(resolveConfig({ project: before }), READY);
  assert.deepEqual(
    legacyMatrix.hints.filter(({ level }) => level !== 'info'),
    [],
  );

  const repeat = await apply(existing, '--setup', 'review');
  assert.match(repeat, /Nothing was written/u);
  assert.equal(textOf(existing), before);
});

test('agents apply accepts whitespace in --writers and --reviewers, keeps --scope comma-only, and refuses spaces inside model names', async (t) => {
  const comma = makeProject(t, verifyOnly);
  const space = makeProject(t, verifyOnly);
  for (const project of [comma, space]) {
    mkdirSync(join(project.folder, 'src', 'a'), { recursive: true });
    mkdirSync(join(project.folder, 'packages', 'my pkg'), { recursive: true });
  }

  await apply(
    comma,
    '--setup',
    'review',
    '--writers',
    'claude,codex',
    '--reviewers',
    'gpt-6.1-sol:xhigh,gemini-4-neon:high',
    '--scope',
    'src/a,packages/my pkg',
    '--pay',
    'api',
  );
  await apply(
    space,
    '--setup',
    'review',
    '--writers',
    'claude codex',
    '--reviewers',
    'gpt-6.1-sol:xhigh gemini-4-neon:high',
    '--scope',
    'src/a,packages/my pkg',
    '--pay',
    'api',
  );
  assert.equal(textOf(space), textOf(comma));
  assert.deepEqual(reviewSettings(resolveConfig({ project: textOf(space) })).required[0]?.paths, [
    'packages/my pkg/',
    'src/a/',
    'temrax.config.json',
  ]);

  const unchanged = textOf(space);
  const refusals: readonly (readonly string[])[] = [
    ['--setup', 'review', '--writers', 'claude,,codex'],
    ['--setup', 'review', '--writers', 'claude claude'],
    ['--setup', 'review', '--writers', 'claude', '--reviewers', 'gpt 6.1:xhigh'],
    ['--setup', 'review-and-qa', '--writers', 'claude', '--qa', 'claude-opus 5:high'],
    ['--setup', 'review', '--writers', 'claude', '--image', 'gpt-6.1 terra:high'],
  ];
  for (const args of refusals) {
    const answer = await space.run('agents', 'apply', '--repository', space.folder, ...args);
    assert.equal(answer.exit, EXIT.refused, args.join(' '));
    const parsed = JSON.parse(answer.text);
    assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
    assert.equal(textOf(space), unchanged, args.join(' '));
  }
});
