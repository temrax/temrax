// `temrax agents review`: the lists it writes choose exactly the agents that were named for each
// author, a setup keeps them, and a refusal writes nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { assignReview } from '@temrax/review';
import type { DeclaredAuthor } from '@temrax/review';
import { candidate, inputOf } from '../../review/test/support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import type { Author, Setup } from '../src/agents/matrix.ts';
import { makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { memoryProject, type MemoryProject } from './support/agents-decisions.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project | MemoryProject) =>
  'file' in project ? project.file : JSON.parse(textOf(project));
const write = (project: Project, command: string, ...options: string[]) =>
  project.run('agents', command, '--repository', project.folder, ...options);
async function written(project: Project, command: string, ...options: string[]) {
  const { exit, text } = await write(project, command, ...options);
  assert.equal(exit, EXIT.passed, text);
  return text;
}

const OPUS = 'claude-opus-5-6:high';
const FABLE = 'claude-fable-5-2:high';
const ASTRA = 'gpt-6.3-astra:high';
const NEON = 'gemini-4-neon:xhigh';
const CARBON = 'gemini-4-carbon:high';

/** A project where models of all three vendors write and a review is on. */
async function reviewed(t: TestContext) {
  const project = makeProject(t, verifyOnly);
  await written(project, 'apply', '--setup', 'review', '--writers', 'claude,codex,antigravity');
  return project;
}
function memoryReviewed() {
  const project = memoryProject(verifyOnly);
  project.apply('review', { writers: 'claude,codex,antigravity' });
  return project;
}

/** Who may review this work, in the order in which `review run` tries them. */
function reviewersOf(
  project: Project | MemoryProject,
  authors: readonly (readonly [family: string, model: string, kind?: DeclaredAuthor['kind']])[],
  first: string | null = null,
) {
  const answer = assignReview(
    inputOf({
      role: first === null ? 'review' : 'second-review',
      firstReview: first === null ? null : { family: 'any', model: first },
      authors: {
        candidate,
        entries: authors.map(([family, model, kind = 'author']) => ({ kind, family, model })),
      },
    }),
    resolveConfig({
      project: 'file' in project ? JSON.stringify(project.file) : textOf(project),
    }),
  );
  return answer.status === 'assigned'
    ? answer.eligible.map(({ profile: { model, effort } }) => `${model}:${effort}`)
    : answer.reason.code;
}

test('a missing QA planner does not excuse a new first model from the wrong vendor', async (t) => {
  const project = await reviewed(t);
  const file = fileOf(project);
  file.schemaVersion = 10;
  file.qa = { required: [{ role: 'second-review', paths: 'repository' }] };
  file.router.assignments = file.router.assignments.filter(
    ({ role }: { role: string }) => role !== 'second-review',
  );
  project.write(file);
  const before = textOf(project);
  const missing = /No model is assigned to the QA agent second-review/u;
  assert.match((await project.show()).text, missing);
  const choice = ['--written-by', 'anthropic', '--by', 'openai', '--second'];
  const invalid = await write(project, 'review', ...choice, 'google');
  assert.equal(invalid.exit, EXIT.refused, invalid.text);
  assert.match(
    invalid.text,
    /The first model of the agent second-review must be one of Anthropic/u,
  );
  assert.equal(textOf(project), before);
  const unchanged = await written(project, 'review', '--written-by', 'anthropic', '--by', 'openai');
  assert.match(unchanged, missing);
});

test('agents review keeps an existing QA stop visible while changing reviewers', async (t) => {
  const project = await reviewed(t);
  const file = fileOf(project);
  file.schemaVersion = 10;
  file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
  const model = file.models.find((m: { provider: string }) => m.provider === 'openai');
  const assignment = { role: 'qa-engineer', profiles: [model.id] };
  file.router.assignments.push(assignment);
  project.write(file);
  const stop = /STOPS: The first model of the agent qa-engineer must be one of Anthropic/u;
  assert.match((await project.show()).text, stop);
  const text = await written(project, 'review', '--written-by', 'openai', '--by', 'anthropic');
  assert.match(text, stop);
  assert.deepEqual(
    fileOf(project).router.assignments.find(
      (entry: { role: string }) => entry.role === 'qa-engineer',
    ),
    assignment,
  );
  assert.equal(fileOf(project).review.writtenBy[0].family, 'gpt');
  const before = textOf(project);
  const invalid = await write(project, 'review', '--written-by', 'openai', '--by', 'openai');
  assert.equal(invalid.exit, EXIT.refused);
  assert.equal(textOf(project), before);
});

test('review edits grant access to named first, fallback and second reviewers but not to QA', async (t) => {
  const project = makeProject(t, verifyOnly);
  await written(project, 'apply', '--setup', 'review-and-qa', '--writers', 'claude');
  const file = fileOf(project);
  file.security.providerData = [];
  project.write(file);
  const args = ['--written-by', 'anthropic', '--by', `${ASTRA},${NEON}`, '--second', OPUS];
  const ungranted = /Anthropic may not receive project data for qa/u;
  assert.match((await project.show()).text, ungranted);
  assert.match(await written(project, 'review', ...args), ungranted);
  const byProvider = () =>
    fileOf(project).security.providerData.sort((a: { provider: string }, b: { provider: string }) =>
      a.provider.localeCompare(b.provider),
    );
  const access = (provider: string) => ({
    provider,
    operations: ['review'],
    sides: ['base', 'candidate'],
    attachments: false,
  });
  assert.deepEqual(byProvider(), [access('anthropic'), access('google'), access('openai')]);
  const before = textOf(project);
  await written(project, 'review', ...args);
  assert.equal(textOf(project), before);
  await written(project, 'apply', '--setup', 'review-and-qa', '--writers', 'claude');
  assert.deepEqual(byProvider()[0], { ...access('anthropic'), operations: ['review', 'qa'] });
});

test('a whole matrix of reviewers for three vendors and one model chooses exactly these agents', async (t) => {
  const project = await reviewed(t);
  const others = ['--by', `${OPUS},${FABLE},${NEON}`, '--second', `${ASTRA},${OPUS},${CARBON}`];
  const text = await written(
    project,
    'review',
    ...['--written-by', 'anthropic', '--by', `${ASTRA},${NEON}`],
    ...['--second', `${OPUS},${ASTRA},${CARBON}`],
    ...['--written-by', 'gpt-6.1-sol', '--by', `${OPUS},${NEON}`],
    ...['--written-by', 'openai', ...others],
    ...['--written-by', 'google', ...others],
  );

  const claude = ['claude', 'claude-opus-5-6'] as const;
  const sol = ['gpt', 'gpt-6.1-sol'] as const;
  const astra = ['gpt', 'gpt-6.3-astra'] as const;
  const neon = ['gemini', 'gemini-4-neon'] as const;
  assert.deepEqual(reviewersOf(project, [claude]), [ASTRA, NEON]);
  assert.deepEqual(reviewersOf(project, [['claude', 'claude-new-model']]), [ASTRA, NEON]);
  assert.deepEqual(reviewersOf(project, [sol]), [OPUS, NEON]);
  assert.deepEqual(reviewersOf(project, [astra]), [OPUS, FABLE, NEON]);
  // The family rule still leaves out the vendor of the work, a co-author's included.
  assert.deepEqual(reviewersOf(project, [neon]), [OPUS, FABLE]);
  assert.deepEqual(reviewersOf(project, [astra, [...neon, 'co-author']]), [OPUS, FABLE]);
  assert.deepEqual(reviewersOf(project, [claude], 'gpt-6.3-astra'), [OPUS, CARBON]);
  assert.deepEqual(reviewersOf(project, [astra], 'claude-opus-5-6'), [ASTRA, CARBON]);
  assert.deepEqual(reviewersOf(project, [neon], 'claude-opus-5-6'), [ASTRA, CARBON]);

  assert.match(text, /\n {2}Work of Anthropic is reviewed by gpt-6\.3-astra:high\.\n/u);
  assert.match(
    text,
    /\n {2}Work of OpenAI is reviewed by claude-opus-5-6:high, then claude-fable/u,
  );
  assert.match(text, /\n {2}Work of OpenAI is reviewed a second time by gpt-6\.3-astra:high\.\n/u);
  assert.match(text, /\n {2}Nothing asks for a second review yet\./u);
  assert.match(
    text,
    /\n {2}Check: Google may receive project data: review, base and candidate\.\n/u,
  );
  // A model with a list of its own stands below its vendor.
  assert.match(
    text,
    /\n {2}OpenAI +claude-opus-5-6:high +claude-fable-5-2:high +review\n {4}only gpt-6\.1-sol +claude-opus-5-6:high +- +review\n/u,
  );
  assert.equal(text.match(/only gpt-6\.1-sol/gu)!.length, 1);
  const table = (await project.show()).text;
  assert.match(table, /\n {2}Anthropic +gpt-6\.3-astra:high +- +review\n/u);
  assert.match(table, /\n {2}Google +claude-opus-5-6:high +claude-fable-5-2:high +review\n/u);
  assert.match(table, /\n {2}Anthropic +claude-opus-5-6:high +- +second-review\n/u);
  const shown = await project.show({}, '--all');
  assert.match(shown.text, /\n {2}review \(work of Google\) 2 +claude-fable-5-2:high /u);
  assert.match(shown.text, /\n {4}only gpt-6\.1-sol +claude-opus-5-6:high +- +review\n/u);
  const { workingFolder } = JSON.parse((await project.show({}, '--json')).text);
  assert.deepEqual(
    workingFolder.matrix.pairings
      .filter(({ agent }: { agent: string }) => agent === 'review')
      .map(({ author, ...shown }: { author: Author; reviewer: Setup; fallback: Setup | null }) => [
        ...[author.provider, author.model],
        ...[shown.reviewer, shown.fallback].map((unit) => unit && `${unit.model}:${unit.effort}`),
      ]),
    [
      ['anthropic', null, ASTRA, null],
      ['openai', null, OPUS, FABLE],
      ['openai', 'gpt-6.1-sol', OPUS, null],
      ['google', null, OPUS, FABLE],
    ],
  );

  // The first of the two works is the general list of the second review.
  const file = fileOf(project);
  const listOf = (role: string) =>
    file.router.assignments.find((entry: { role: string }) => entry.role === role).profiles;
  const modelsOf = (profiles: readonly string[]) =>
    profiles.map((id) => {
      const { model, effort } = file.models.find((entry: { id: string }) => entry.id === id);
      return `${model}:${effort}`;
    });
  assert.deepEqual(modelsOf(listOf('second-review')), [OPUS, ASTRA, CARBON]);

  // Written by hand with names of its own the same file chooses the same.
  const hand = JSON.parse(textOf(project)) as typeof file;
  const units = { opus: OPUS, fable: FABLE, astra: ASTRA, neon: NEON, carbon: CARBON };
  const vendors = { claude: 'anthropic', gpt: 'openai', gemini: 'google' } as const;
  hand.models = Object.entries(units).map(([id, unit]) => {
    const [model, effort] = unit.split(':') as [string, string];
    const family = model.split('-')[0] as keyof typeof vendors;
    return { id, provider: vendors[family], family, model, effort };
  });
  hand.models.push({ ...hand.models[2], id: 'sol', model: 'gpt-6.1-sol' });
  const [rest, then] = [
    ['opus', 'fable', 'neon'],
    ['astra', 'opus', 'carbon'],
  ];
  hand.review.writtenBy = [
    { role: 'review', family: 'claude', profiles: ['astra', 'neon'] },
    { role: 'review', model: 'gpt-6.1-sol', profiles: ['opus', 'neon'] },
    { role: 'review', family: 'gpt', profiles: rest },
    { role: 'review', family: 'gemini', profiles: rest },
    { role: 'second-review', family: 'claude', profiles: ['opus', 'astra', 'carbon'] },
    { role: 'second-review', family: 'gpt', profiles: then },
    { role: 'second-review', family: 'gemini', profiles: then },
  ];
  hand.router.assignments = [
    { role: 'review', profiles: rest },
    { role: 'second-review', profiles: ['opus', 'astra', 'carbon'] },
  ];
  const chosen = () => [
    ...[claude, sol, astra, neon].map((author) => reviewersOf(project, [author])),
    reviewersOf(project, [claude], 'gpt-6.3-astra'),
    ...[astra, neon].map((author) => reviewersOf(project, [author], 'claude-opus-5-6')),
  ];
  const byCommand = chosen();
  project.write(hand);
  assert.deepEqual(chosen(), byCommand);
  // The general list alone does the same for the two vendors whose own one is equal to it.
  const lists = hand.review.writtenBy;
  const whole = (await project.show()).text;
  hand.review.writtenBy = lists.filter(
    ({ role, family }: { role: string; family?: string }) =>
      role !== 'review' || (family !== 'gpt' && family !== 'gemini'),
  );
  project.write(hand);
  assert.deepEqual(chosen(), byCommand);
  const pairs = (text: string) => text.match(/\n(?: {2}\w| {4}only ).*:high .* +review(?=\n)/gu);
  assert.equal(pairs(whole)!.length, 4);
  assert.deepEqual(pairs((await project.show()).text), pairs(whole));
  hand.review.writtenBy = lists;
  project.write(hand);
  // Works by more than one, against the general list Opus, Fable, Neon.
  const opus = ['claude', 'claude-opus-5-5'] as const;
  const both = ['claude', 'claude-fable-5-2'] as const;
  assert.deepEqual(reviewersOf(project, [opus, sol]), [NEON]);
  assert.deepEqual(reviewersOf(project, [opus, [...astra, 'co-author']]), [NEON]);
  assert.deepEqual(reviewersOf(project, [opus, both]), [ASTRA, NEON]);
  assert.deepEqual(reviewersOf(project, [opus, [...neon, 'co-author']]), [ASTRA]);
  assert.deepEqual(reviewersOf(project, [opus, [...sol, 'writer']]), [NEON]);
  const helpers = [[...neon, 'co-author'] as const, [...sol, 'writer'] as const];
  assert.equal(reviewersOf(project, [opus, ...helpers]), 'no_eligible_profile');
  assert.deepEqual(reviewersOf(project, [astra, neon]), [OPUS, FABLE]);
  for (const model of ['gpt-6.1-so', 'gpt-6.1-sol-mini'])
    assert.deepEqual(reviewersOf(project, [['gpt', model]]), [OPUS, FABLE, NEON], model);
  assert.deepEqual(reviewersOf(project, [claude], 'gemini-4-neon'), [OPUS, ASTRA, CARBON]);
  assert.deepEqual(reviewersOf(project, [neon], 'claude-fable-5-2'), [ASTRA, OPUS, CARBON]);
  // A chosen list with nobody left does not fall back to the general one.
  hand.review.writtenBy[3] = { role: 'review', family: 'gemini', profiles: ['neon'] };
  project.write(hand);
  assert.equal(reviewersOf(project, [neon]), 'no_eligible_profile');
  // Within one family another model of it may review.
  hand.review.familyMode = 'single-family';
  project.write(hand);
  assert.deepEqual(reviewersOf(project, [['gemini', 'gemini-4-carbon']]), [NEON]);
  assert.equal(reviewersOf(project, [neon]), 'no_eligible_profile');
  delete hand.review.familyMode;
  // Two works that reach the same list by different entries.
  hand.review.writtenBy[3] = { role: 'review', family: 'gemini', profiles: ['opus', 'neon'] };
  project.write(hand);
  assert.deepEqual(reviewersOf(project, [sol, neon]), [OPUS]);
  // The same profiles in another order are another list, so the general one counts for both.
  hand.review.writtenBy[3] = { role: 'review', family: 'gemini', profiles: rest.toReversed() };
  hand.router.assignments[0].profiles = ['fable', 'neon'];
  project.write(hand);
  assert.deepEqual(reviewersOf(project, [astra, neon]), [FABLE]);

  // A setup keeps every line of both lists, over a key with its name, too.
  project.write(file);
  await written(project, 'apply', '--setup', 'review', '--pay', 'api');
  const paid = textOf(project);
  assert.deepEqual(fileOf(project).review.writtenBy, file.review.writtenBy);
  assert.match(await written(project, 'apply', '--setup', 'review'), /Nothing was written/u);
  assert.equal(textOf(project), paid);
});

test('a vendor stands for the agent it reviews with, and a ring is one command', async (t) => {
  const project = await reviewed(t);
  const ring = [
    ...['--written-by', 'anthropic', '--by', 'openai'],
    ...['--written-by', 'openai', '--by', 'google'],
    ...['--written-by', 'google', '--by', 'anthropic'],
  ];
  await written(project, 'review', ...ring);
  const config = resolveConfig({ project: textOf(project) });
  const pairs = describeAgents(config, READY).pairings.map(({ author, reviewer, chosenBy }) => [
    ...[author.provider, reviewer?.provider, reviewer?.model, chosenBy],
  ]);
  assert.deepEqual(pairs, [
    // Those of the setup stay the agents of their vendors.
    ['anthropic', 'openai', 'gpt-6.1-sol', 'family'],
    ['openai', 'google', 'gemini-4-neon', 'family'],
    ['google', 'anthropic', 'claude-opus-5-6', 'family'],
  ]);

  // Again it changes nothing. One other entry leaves every other line as it is.
  const before = textOf(project);
  assert.match(await written(project, 'review', ...ring), /Nothing was written/u);
  assert.equal(textOf(project), before);
  await written(project, 'review', '--written-by', 'anthropic', '--by', 'google');
  const lines = textOf(project).split('\n');
  const old = before.split('\n');
  assert.equal(lines.length, old.length);
  assert.equal(lines.filter((line, index) => line !== old[index]).length, 1);
  assert.deepEqual(reviewersOf(project, [['claude', 'claude-opus-5-5']]), ['gemini-4-neon:high']);
});

test('a setup keeps the reviewers of an author with all they need, and no review takes them along', async (t) => {
  const project = await reviewed(t);
  await written(
    project,
    'review',
    ...['--written-by', 'claude-haiku-5-5', '--by', ASTRA],
    ...['--written-by', 'openai', '--by', 'anthropic'],
    ...['--written-by', 'google', '--by', 'openai'],
  );
  const { writtenBy } = fileOf(project).review;
  // Neither the present reviewers nor Google as a writer are in the new setup.
  await written(project, 'apply', '--setup', 'review', '--writers', 'claude', '--reviewers', ASTRA);
  assert.deepEqual(fileOf(project).review.writtenBy, writtenBy);
  assert.deepEqual(reviewersOf(project, [['claude', 'claude-opus-5-6']]), [ASTRA]);
  assert.deepEqual(reviewersOf(project, [['claude', 'claude-haiku-5-5']]), [ASTRA]);
  assert.deepEqual(reviewersOf(project, [['gpt', 'gpt-6.1-sol']]), ['claude-opus-5-6:high']);
  assert.deepEqual(reviewersOf(project, [['gemini', 'gemini-4-neon']]), ['gpt-6.1-sol:xhigh']);
  const providers = () =>
    (fileOf(project).security?.providerData ?? []).map(
      ({ provider }: { provider: string }) => provider,
    );
  assert.deepEqual(new Set(providers()), new Set(['openai', 'anthropic']));

  await written(project, 'apply', '--setup', 'verify');
  assert.equal(fileOf(project).review, undefined);
  assert.deepEqual(providers(), []);
});

test('review turns off with everything that the reviewers of single authors brought', () => {
  const project = memoryProject(verifyOnly);
  const off = () => {
    project.apply('verify');
    const { schemaVersion: _, router, ...rest } = fileOf(project);
    const { schemaVersion: __, ...before } = verifyOnly;
    assert.deepEqual([router, rest], [{ route: 'subscription-only' }, before]);
  };
  project.apply('review', { writers: 'claude' });
  project.review({ writtenBy: 'anthropic', by: 'openai', second: 'google' });
  off();
  project.apply('review', { writers: 'claude,codex,antigravity' });
  project.review(
    { writtenBy: 'anthropic', by: ASTRA, second: `${OPUS},${CARBON}` },
    { writtenBy: 'gpt-6.1-sol', by: FABLE },
  );
  off();

  // A list that is replaced leaves no profile behind. It would look like that of a writer.
  project.apply('review', { writers: 'claude' });
  const { models } = fileOf(project);
  project.review({ writtenBy: 'anthropic', by: 'google' });
  project.review({ writtenBy: 'anthropic', by: 'openai' });
  assert.deepEqual(fileOf(project).models, models);
});

test('one model for both reviews, an unknown name and the general second list are said', async (t) => {
  const project = await reviewed(t);
  const anthropic = ['--written-by', 'anthropic', '--by', 'openai'];
  const same = await written(project, 'review', ...anthropic, '--second', 'openai');
  assert.match(same, /Check: Both reviews of work of Anthropic are by gpt-6\.1-sol\./u);
  assert.match(same, /Work of every other author gets its second review from the first of these/u);
  const other = await written(project, 'review', ...anthropic, '--second', 'google');
  assert.doesNotMatch(other, /Both reviews of work of Anthropic|every other author/u);
  const typo = await written(
    project,
    'review',
    '--written-by',
    'claude-opuss-5-5',
    '--by',
    'openai',
  );
  assert.match(typo, /Check: Temrax does not know the model claude-opuss-5-5\./u);

  // The way out of a project without a review is a command that works.
  project.write(verifyOnly);
  const { text } = await write(project, 'review', ...anthropic);
  const [, command] = /first: temrax (agents apply [^.]+)\./u.exec(JSON.parse(text).message)!;
  const { exit } = await project.run(...command!.split(' '), '--repository', project.folder);
  assert.equal(exit, EXIT.passed);
});

test('what cannot be a reviewer or an author is refused, and the file stays', async (t) => {
  const project = await reviewed(t);
  const before = textOf(project);
  const anthropic = ['--written-by', 'anthropic'];
  for (const [code, ...options] of [
    ['missing_option'],
    ['missing_option', ...anthropic],
    ['invalid_option', '--by', 'openai', ...anthropic],
    ['invalid_option', ...anthropic, '--by', 'openai,openai'],
    ['invalid_option', ...anthropic, '--by', 'openai', '--by', 'google'],
    ['invalid_option', ...anthropic, '--by', 'openai', ...anthropic, '--by', 'google'],
    ['invalid_option', ...anthropic, '--by', 'codex'],
    ['invalid_option', ...anthropic, '--by', 'gpt-6.1-sol:loud'],
    ['invalid_option', '--written-by', 'claude', '--by', 'openai'],
    ['no_eligible_profile', ...anthropic, '--by', FABLE],
    ['no_eligible_profile', '--written-by', 'gpt-6.1-sol', '--by', 'openai'],
    // The first work would be fine. Neither is written.
    [
      ...['no_eligible_profile', ...anthropic, '--by', 'google'],
      ...['--written-by', 'openai', '--by', 'openai', '--written-by', 'google', '--by', 'openai'],
    ],
    ['config_changed', ...anthropic, '--by', 'openai', '--expect', '0123456789ab'],
  ] as [string, ...string[]][]) {
    const { exit, text } = await write(project, 'review', ...options);
    assert.equal(exit, EXIT.refused, options.join(' '));
    assert.equal(JSON.parse(text).refusal, code, options.join(' '));
    assert.equal(textOf(project), before);
  }
  // The fingerprint may stand behind any work.
  const fingerprint = /\((?<print>[0-9a-f]{12})\)/u.exec((await project.show()).text)!.groups!
    .print!;
  const works = [...anthropic, '--by', 'openai', '--expect', fingerprint];
  await written(project, 'review', ...works, '--written-by', 'openai', '--by', 'google');

  // Reviewers for an author do not turn a review on, and several review agents need a decision.
  for (const [code, file] of [
    ['role_unassigned', verifyOnly],
    [
      'agents_unsupported',
      {
        ...fileOf(project),
        review: {
          ...fileOf(project).review,
          required: [
            { role: 'review', paths: 'repository' },
            { role: 'extra', paths: 'repository' },
          ],
        },
      },
    ],
  ] as const) {
    project.write(file);
    const { text } = await write(project, 'review', ...anthropic, '--by', 'openai');
    assert.equal(JSON.parse(text).refusal, code);
    assert.deepEqual(fileOf(project), file);
  }
});

test('a list of its own is checked like every other, and its dead end names the way out', () => {
  const project = memoryReviewed();
  project.review({ writtenBy: 'openai', by: 'google' });
  const file = fileOf(project);
  const describe = (value: object, computer = READY) =>
    describeAgents(resolveConfig({ project: JSON.stringify(value) }), computer);
  const withoutGoogle = { ...READY, clients: { ...READY.clients, agy: false } };
  const [missing] = describe(file, withoutGoogle).hints;
  assert.deepEqual([missing?.level, missing?.code], ['warning', 'route_unsupported']);

  const codesOf = (value: object) =>
    describe(value).pairings.map(({ author, code }) => [author.family, code]);
  // Over API keys only the reviewer of this list has no name of a key.
  const byKey = structuredClone(file);
  Object.assign(byKey.router, { route: 'api-first', maxBudgetUsd: 5 });
  byKey.credentials = {
    names: ['anthropic', 'openai'].map((provider) => ({
      ...{ provider, name: `TEMRAX_${provider.toUpperCase()}_API_KEY` },
    })),
  };
  assert.deepEqual(codesOf(byKey), [
    ['claude', null],
    ['gpt', 'key_missing'],
    ['gemini', null],
  ]);
  assert.deepEqual(
    describe(byKey).agents.map(({ provider, writtenBy, refusal }) => [
      provider,
      !!writtenBy,
      refusal,
    ]),
    [
      ['openai', false, null],
      ['anthropic', false, null],
      ['google', true, 'key_missing'],
    ],
  );

  // The key itself is a matter of this computer, so the reviewer stays and a hint says it.
  const named = structuredClone(byKey);
  named.credentials.names.push({ provider: 'google', name: 'TEMRAX_GOOGLE_API_KEY' });
  assert.deepEqual(codesOf(named)[1], ['gpt', null]);
  const withoutKey = { ...READY, keys: { TEMRAX_GOOGLE_API_KEY: 'not_set' } } as const;
  assert.ok(
    describe(named, withoutKey).hints.some(
      ({ level, code, cause }) =>
        level === 'warning' && code === 'key_missing' && cause.includes('TEMRAX_GOOGLE_API_KEY'),
    ),
  );
  // Without a release nothing is sent.
  const unreleased = structuredClone(file);
  unreleased.security.providerData = unreleased.security.providerData.filter(
    ({ provider }: { provider: string }) => provider !== 'google',
  );
  assert.deepEqual(codesOf(unreleased)[1], ['gpt', 'provider_data_unreleased']);
  // A provider that Temrax does not have.
  const unknown = structuredClone(file);
  const [listed] = unknown.review.writtenBy[0].profiles;
  Object.assign(
    unknown.models.find(({ id }: { id: string }) => id === listed),
    {
      ...{ provider: 'example', model: 'example-model' },
    },
  );
  unknown.security.providerData.push({ ...unknown.security.providerData[0], provider: 'example' });
  assert.deepEqual(codesOf(unknown)[1], ['gpt', 'route_unsupported']);

  file.review.writtenBy[0].profiles = ['openai-review'];
  const { hints } = describe(file);
  assert.deepEqual(codesOf(file), [
    ['claude', null],
    ['gpt', 'no_eligible_profile'],
    ['gemini', null],
  ]);
  const stop = hints.find(({ code }) => code === 'no_eligible_profile')!;
  assert.equal(stop.level, 'warning');
  assert.match(stop.next, /temrax agents review --written-by openai --by/u);
});

test('unknown options and option=value on either side of agents review list every accepted option', async (t) => {
  const project = await reviewed(t);
  const all = 'This command accepts --by, --expect, --git, --repository, --second, --written-by.';
  const help = 'Run temrax agents review --help to see valid options.';
  const cases: readonly (readonly [readonly string[], string])[] = [
    [['--bogus'], `unknown option --bogus. ${all} ${help} Nothing was written.`],
    [
      ['--written-by', 'anthropic', '--by', 'openai', '--bogus'],
      `unknown option --bogus. ${all} ${help} Nothing was written.`,
    ],
    [
      ['--by=openai'],
      `option --by takes its value after a space, not behind "=". ${all} Nothing was written.`,
    ],
    [
      ['--written-by=anthropic', '--by', 'openai'],
      `option --written-by takes its value after a space, not behind "=". ${all} Nothing was written.`,
    ],
    [
      ['--written-by', 'anthropic', '--by', 'openai', `--repository=${project.folder}`],
      `option --repository takes its value after a space, not behind "=". ${all} Nothing was written.`,
    ],
    [
      ['--written-by', 'anthropic', '--by', 'openai', '--expect=0123456789ab'],
      `option --expect takes its value after a space, not behind "=". ${all} Nothing was written.`,
    ],
  ];
  for (const [args, expected] of cases) {
    const { exit, text } = await project.run('agents', 'review', ...args);
    assert.equal(exit, EXIT.refused, args.join(' '));
    const parsed = JSON.parse(text);
    assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
    assert.equal(parsed.message, expected, args.join(' '));
  }
});

test('agents review accepts comma and whitespace in --by and --second identically and refuses names with spaces inside', async (t) => {
  const comma = await reviewed(t);
  const space = await reviewed(t);

  await written(
    comma,
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai,gpt-6.1-sol:xhigh',
    '--second',
    `google,${NEON}`,
  );
  await written(
    space,
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'openai gpt-6.1-sol:xhigh',
    '--second',
    `google ${NEON}`,
  );
  assert.equal(textOf(space), textOf(comma));

  const unchanged = textOf(space);
  const refusals: readonly (readonly string[])[] = [
    ['--written-by', 'openai/my model', '--by', 'anthropic'],
    ['--written-by', 'claude-opus 5', '--by', 'openai'],
    ['--written-by', 'anthropic', '--by', 'bad model'],
    ['--written-by', 'anthropic', '--by', 'openai/my model:high'],
    ['--written-by', 'anthropic', '--by', 'openai,,google'],
    ['--written-by', 'anthropic', '--by', 'openai', '--second', 'bad model'],
  ];
  for (const args of refusals) {
    const answer = await write(space, 'review', ...args);
    assert.equal(answer.exit, EXIT.refused, args.join(' '));
    const parsed = JSON.parse(answer.text);
    assert.equal(parsed.refusal, 'invalid_option', args.join(' '));
    assert.equal(textOf(space), unchanged, args.join(' '));
  }
});
