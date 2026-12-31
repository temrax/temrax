// What reviewers for single authors need and leave behind: releases, keys, a budget, the second
// review beside the first one, and nothing once the review is off.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { describeAgents } from '../src/agents/matrix.ts';
import { EXIT } from '../src/outcome.ts';
import { makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { memoryProject, type MemoryProject } from './support/agents-decisions.ts';

type Project = ReturnType<typeof makeProject>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project | MemoryProject) =>
  'file' in project ? project.file : JSON.parse(textOf(project));
const call = (project: Project, command: string, ...options: string[]) =>
  project.run('agents', command, '--repository', project.folder, ...options);
async function written(project: Project, command: string, ...options: string[]) {
  const { exit, text } = await call(project, command, ...options);
  assert.equal(exit, EXIT.passed, text);
  return text;
}
/** The refusal of a call that must leave the file as it is. */
async function refused(project: Project, command: string, ...options: string[]) {
  const before = textOf(project);
  const { exit, text } = await call(project, command, ...options);
  assert.equal(exit, EXIT.refused, text);
  assert.equal(textOf(project), before);
  return JSON.parse(text) as { refusal: string; message: string };
}
const describe = (file: object) =>
  describeAgents(resolveConfig({ project: JSON.stringify(file) }), READY);
const releases = (project: Project | MemoryProject) =>
  Object.fromEntries(
    (fileOf(project).security?.providerData ?? []).map(
      ({ provider, operations }: { provider: string; operations: string[] }) => [
        provider,
        operations.join(),
      ],
    ),
  );

const ANTHROPIC = ['--written-by', 'anthropic'];
const OPENAI = ['--written-by', 'openai'];
async function reviewed(t: TestContext, writers: string, setup = 'review') {
  const project = makeProject(t, verifyOnly);
  await written(project, 'apply', '--setup', setup, '--writers', writers);
  return project;
}
function memoryReviewed(writers: string, setup: 'review' | 'review-and-qa' = 'review') {
  const project = memoryProject(verifyOnly);
  project.apply(setup, { writers });
  return project;
}

test('one model for both reviews is said whichever of the two lists changes', async (t) => {
  const project = await reviewed(t, 'claude,codex');
  await written(project, 'review', ...ANTHROPIC, '--by', 'openai', '--second', 'google');
  const changed = await written(project, 'review', ...ANTHROPIC, '--by', 'google');
  assert.match(changed, /Check: Both reviews of work of Anthropic are by gemini-4-neon\./u);
  assert.doesNotMatch(changed, /is reviewed a second time/u);
  // The first list for a second review is that of every writer.
  const fresh = await reviewed(t, 'claude,codex');
  const general = await written(
    fresh,
    'review',
    ...[...ANTHROPIC, '--by', 'openai', '--second', 'claude-opus-5-6:high'],
  );
  assert.match(general, /Check: Both reviews of work of OpenAI are by claude-opus-5-6\./u);
  assert.doesNotMatch(general, /Both reviews of work of (?:Anthropic|Google)/u);
});

test('one model for both reviews is said for a model that only one of the two lists names', async (t) => {
  const opus = ['--written-by', 'claude-opus-5-5'];
  const said = /Check: Both reviews of work of claude-opus-5-5 are by gemini-4-neon\./u;
  const ofFamily = /Both reviews of work of Anthropic/u;
  // Only the second list names the model. The call changes the first one, for the whole family.
  const second = await reviewed(t, 'claude,codex');
  await written(second, 'review', ...ANTHROPIC, '--by', 'openai', '--second', 'openai');
  await written(second, 'review', ...opus, '--by', 'openai', '--second', 'google');
  const file = fileOf(second);
  file.review.writtenBy = file.review.writtenBy.filter(
    ({ role, model }: { role: string; model?: string }) => role !== 'review' || !model,
  );
  second.write(file);
  const changed = await written(second, 'review', ...ANTHROPIC, '--by', 'google');
  assert.match(changed, said);
  assert.doesNotMatch(changed, ofFamily);
  // Only the first list names it. The call changes the second one.
  const first = await reviewed(t, 'claude,codex');
  await written(first, 'review', ...opus, '--by', 'google');
  const other = await written(
    first,
    'review',
    ...[...ANTHROPIC, '--by', 'openai', '--second', 'google'],
  );
  assert.match(other, said);
  assert.doesNotMatch(other, ofFamily);
  // The same for a vendor that writes nothing here as far as the file says.
  const guest = await reviewed(t, 'claude');
  const carbon = ['--written-by', 'gemini-4-carbon', '--by', 'openai', '--second', 'anthropic'];
  await written(guest, 'review', ...carbon);
  const lists = fileOf(guest);
  lists.review.writtenBy.shift();
  guest.write(lists);
  assert.match(
    await written(guest, 'review', '--written-by', 'google', '--by', 'anthropic'),
    /Check: Both reviews of work of gemini-4-carbon are by claude-opus-5-6\./u,
  );
});

test('a model with another first review shows the second one that follows from it', () => {
  const project = memoryReviewed('claude,codex,antigravity');
  project.review({
    writtenBy: 'openai',
    by: 'google',
    second: 'claude-opus-5-6:high,gpt-6.3-astra:high',
  });
  project.review({ writtenBy: 'gpt-6.1-sol', by: 'anthropic' });
  const rows = describe(fileOf(project))
    .pairings.filter(({ author }) => author.family === 'gpt')
    .map(({ agent, author, reviewer }) => [agent, author.model, reviewer?.model]);
  assert.deepEqual(rows, [
    ['review', null, 'gemini-4-neon'],
    ['review', 'gpt-6.1-sol', 'claude-opus-5-6'],
    ['second-review', null, 'claude-opus-5-6'],
    ['second-review', 'gpt-6.1-sol', 'gpt-6.3-astra'],
  ]);
  // Without a difference there is no line of its own.
  project.review({ writtenBy: 'gpt-6.1-sol', by: 'google' });
  const { pairings } = describe(fileOf(project));
  assert.equal(
    pairings.filter(({ agent, author }) => agent === 'second-review' && author.model).length,
    0,
  );
});

test('a second review has to find somebody, and its refusal names its own option', async (t) => {
  const project = await reviewed(t, 'claude');
  const file = fileOf(project);
  file.review.familyPolicy.push({ role: 'second-review', policy: 'other-family' });
  project.write(file);
  const both = [...ANTHROPIC, '--by', 'openai', '--second'];
  const { refusal, message } = await refused(project, 'review', ...both, 'claude-fable-5-2:high');
  assert.equal(refusal, 'no_eligible_profile');
  assert.match(message, /Add one with --second\./u);
  await written(project, 'review', ...both, 'google');

  // Written by hand, the way out names both options.
  const broken = fileOf(project);
  broken.review.writtenBy.find(({ role }: { role: string }) => role !== 'review').profiles = [
    broken.models.find(({ family }: { family: string }) => family === 'claude').id,
  ];
  const { hints } = describe(broken);
  const { next } = hints.find(({ cause }) => cause.includes('written by Anthropic'))!;
  assert.match(next, /review --written-by anthropic --by <vendor> --second <another vendor>/u);
});

test('a payment by key reaches the reviewers of every list, with a budget', async (t) => {
  const project = await reviewed(t, 'claude');
  await written(project, 'review', ...ANTHROPIC, '--by', 'openai', '--second', 'google');
  await written(project, 'apply', '--setup', 'review', '--pay', 'api');
  const keyed = () =>
    fileOf(project).credentials.names.map(({ provider }: { provider: string }) => provider);
  assert.deepEqual(keyed(), ['openai', 'google']);

  // A project that pays by key already: the command adds the key, the budget and enough time.
  const file = fileOf(await reviewed(t, 'claude'));
  file.router = { ...file.router, route: 'api-first', timeoutMs: 600_000 };
  project.write(file);
  const text = await written(project, 'review', ...ANTHROPIC, '--by', 'openai');
  const { maxBudgetUsd, timeoutMs } = fileOf(project).router;
  assert.deepEqual([keyed(), maxBudgetUsd, timeoutMs], [['openai'], 10, 1_800_000]);
  assert.match(text, /Check: Each job over an API key may cost up to 10 USD\./u);
  // Its own budget of nothing is not raised.
  file.router.maxBudgetUsd = 0;
  project.write(file);
  const { refusal } = await refused(project, 'review', ...ANTHROPIC, '--by', 'google');
  assert.equal(refusal, 'budget_exceeded');
});

test('a reviewer of an author gets the release it needs, without what the project withholds', async (t) => {
  const project = await reviewed(t, 'claude,codex');
  const file = fileOf(project);
  file.security.providerData[0].exclude = ['secrets/**'];
  project.write(file);
  const text = await written(project, 'review', ...ANTHROPIC, '--by', 'google');
  const google = fileOf(project).security.providerData.find(
    ({ provider }: { provider: string }) => provider === 'google',
  );
  assert.deepEqual(google.exclude, ['secrets/**']);
  assert.match(text, /Check: Google may receive .* without secrets\/\*\*\./u);
  // Without the release the table names nobody, as for every other reviewer.
  const open = fileOf(project);
  open.security.providerData = open.security.providerData.filter(
    ({ provider }: { provider: string }) => provider !== 'google',
  );
  const row = describe(open).pairings.find(({ author }) => author.family === 'claude');
  assert.equal(row?.code, 'provider_data_unreleased');

  // The family rule skips the vendor of the work, so naming it there releases nothing to it.
  const own = await reviewed(t, 'claude');
  await written(own, 'review', ...ANTHROPIC, '--by', 'openai,anthropic');
  assert.deepEqual(releases(own), { openai: 'review' });
  // A second review may be by the same vendor.
  await written(own, 'review', ...ANTHROPIC, '--by', 'openai', '--second', 'anthropic');
  assert.deepEqual(releases(own), { openai: 'review', anthropic: 'review' });
});

test('an author made known for a list is no writer once the review is off', async (t) => {
  const off = async (project: Project) => {
    await written(project, 'apply', '--setup', 'verify');
    assert.deepEqual([fileOf(project).models, releases(project)], [undefined, {}]);
    assert.deepEqual(fileOf(project).router, { route: 'subscription-only' });
    const { refusal } = await refused(project, 'apply', '--setup', 'review');
    assert.equal(refusal, 'missing_option');
  };
  const other = await reviewed(t, 'claude');
  await written(other, 'review', '--written-by', 'claude-opus-5-6', '--by', 'openai');
  await off(other);
  // Known by a former reviewer.
  const former = await reviewed(t, 'claude');
  await written(former, 'review', '--written-by', 'gpt-6.1-sol', '--by', 'anthropic');
  await written(former, 'apply', '--setup', 'review', '--reviewers', 'gpt-6.3-astra:high');
  await off(former);
});

test('a review by hand with the usual name of a second one stays when the review turns off', () => {
  for (const policy of ['other-family', 'any'])
    for (const writtenBy of [
      undefined,
      // A list for an author makes it no second review. What the policy says counts.
      [{ role: 'second-review', family: 'claude', profiles: ['openai-review'] }],
    ]) {
      const project = memoryReviewed('claude');
      const file = { ...fileOf(project), schemaVersion: 10 };
      const byHand = { role: 'second-review', policy };
      file.router.assignments.push({ role: 'second-review', profiles: ['openai-review'] });
      file.review = { ...file.review, writtenBy };
      file.review.familyPolicy.push(byHand);
      project.write(file);
      project.apply('verify');
      const { router, review, models } = fileOf(project);
      assert.deepEqual(router.assignments, [
        { role: 'second-review', profiles: ['openai-review'] },
      ]);
      assert.deepEqual([review.familyPolicy, review.writtenBy], [[byHand], writtenBy]);
      assert.deepEqual(
        models.map(({ id }: { id: string }) => id),
        ['openai-review', 'claude-author'],
      );
      assert.deepEqual(releases(project), { openai: 'review' });
    }
});

test('a list for a review by hand under the usual name brings the release that it needs', () => {
  const project = memoryReviewed('claude');
  const file = fileOf(project);
  file.router.assignments.push({ role: 'second-review', profiles: ['openai-review'] });
  file.review.familyPolicy.push({ role: 'second-review', policy: 'other-family' });
  project.write(file);
  project.review({ writtenBy: 'anthropic', by: 'openai', second: 'google' });
  assert.deepEqual(releases(project), { openai: 'review', google: 'review' });
});

test('the way to a first review keeps the QA plans, and another name of the agent is kept', async (t) => {
  const project = await reviewed(t, 'claude', 'review-and-qa');
  const file = fileOf(project);
  const { required, ...rest } = file.review;
  project.write({ ...file, review: rest });
  const { refusal, message } = await refused(project, 'review', ...ANTHROPIC, '--by', 'openai');
  assert.equal(refusal, 'role_unassigned');
  assert.match(message, /agents apply --setup review-and-qa --writers claude\./u);
  // That command makes the same call possible.
  await written(project, 'apply', '--setup', 'review-and-qa', '--writers', 'claude');
  await written(project, 'review', ...ANTHROPIC, '--by', 'openai');
  assert.deepEqual(fileOf(project).qa, file.qa);

  const named = JSON.parse(JSON.stringify(file).replaceAll('"role":"review"', '"role":"check"'));
  assert.deepEqual(named.review.required, [{ ...required[0], role: 'check' }]);
  project.write(named);
  await written(project, 'review', ...ANTHROPIC, '--by', 'google');
  const { writtenBy, required: still } = fileOf(project).review;
  assert.deepEqual(writtenBy, [{ role: 'check', family: 'claude', profiles: ['google-review'] }]);
  assert.deepEqual(still, named.review.required);
  assert.deepEqual(releases(project), { openai: 'review', anthropic: 'qa', google: 'review' });
});

test('a project that reviews within one family takes a list of another family and keeps its mode', async (t) => {
  const project = await reviewed(t, 'claude,codex');
  const file = fileOf(project);
  file.review.familyMode = 'single-family';
  project.write(file);
  // The mode itself would allow another model of the family.
  const own = ['--written-by', 'claude-opus-5-5', '--by', 'claude-fable-5-2:high'];
  const { refusal, message } = await refused(project, 'review', ...own);
  assert.equal(refusal, 'no_eligible_profile');
  assert.match(message, /^No reviewer of another family for work written by Anthropic\./u);
  const text = await written(project, 'review', ...ANTHROPIC, '--by', 'google');
  assert.match(text, /\n {2}Work of Anthropic is reviewed by gemini-4-neon:high\.\n/u);
  assert.equal(fileOf(project).review.familyMode, 'single-family');
  // In this mode a vendor may review its own work, so it gets the release for that. Else it gets none.
  for (const [familyMode, expected] of [
    ['single-family', { openai: 'review', anthropic: 'review' }],
    ['cross-family', { openai: 'review' }],
  ] as const) {
    const alone = await reviewed(t, 'claude');
    const own = fileOf(alone);
    own.review.familyMode = familyMode;
    alone.write(own);
    await written(alone, 'review', ...ANTHROPIC, '--by', 'openai,anthropic');
    assert.deepEqual(releases(alone), expected, familyMode);
  }
});

test('a vendor stands for the first of its models in the list that is written', async (t) => {
  const project = makeProject(t, verifyOnly);
  const listed = 'gpt-6.3-astra:high,gpt-6.1-sol:xhigh,claude-fable-5-2:high';
  const setup = ['--setup', 'review', '--writers', 'claude,codex', '--reviewers', listed];
  await written(project, 'apply', ...setup);
  const chosen = (role: string, family: string) =>
    describe(fileOf(project)).pairings.find(
      ({ agent, author }) => agent === role && author.family === family,
    )?.reviewer?.model;
  await written(project, 'review', ...ANTHROPIC, '--by', 'openai', '--second', 'gpt-6.1-sol:xhigh');
  await written(project, 'review', ...OPENAI, '--by', 'anthropic', '--second', 'openai');
  assert.equal(chosen('review', 'claude'), 'gpt-6.3-astra');
  assert.equal(chosen('review', 'gpt'), 'claude-fable-5-2');
  // The lists of the second review come first for a second reviewer.
  assert.equal(chosen('second-review', 'gpt'), 'gpt-6.1-sol');
});

test('a vendor stands for its model in the own list, then the general one, then another, then the suggestion', async (t) => {
  const reviewerOf = (project: Project | MemoryProject, family: string) => {
    const { reviewer } = describe(fileOf(project)).pairings.find(
      ({ author }) => author.family === family && author.model === null,
    )!;
    return `${reviewer?.model}:${reviewer?.effort}`;
  };
  const byAnthropic = ['--by', 'anthropic'];
  const byFableCli = [...OPENAI, '--by', 'claude-fable-5-2:high'];
  const google = ['--written-by', 'google'];
  const byFable = { writtenBy: 'openai', by: 'claude-fable-5-2:high' };

  // Opus stands in the general list and Fable in the one for work of OpenAI.
  const both = await reviewed(t, 'claude,codex');
  await written(both, 'review', ...byFableCli);
  await written(both, 'review', ...OPENAI, ...byAnthropic);
  assert.equal(reviewerOf(both, 'gpt'), 'claude-fable-5-2:high');
  await written(both, 'review', ...google, ...byAnthropic);
  assert.equal(reviewerOf(both, 'gemini'), 'claude-opus-5-6:high');

  // The general list names nobody of Anthropic.
  const another = memoryReviewed('claude');
  another.review(byFable);
  another.review({ writtenBy: 'google', by: 'anthropic' });
  assert.equal(reviewerOf(another, 'gemini'), 'claude-fable-5-2:high');

  // No list names anybody of the vendor.
  const none = memoryReviewed('claude');
  none.review({ writtenBy: 'openai', by: 'anthropic' });
  assert.equal(reviewerOf(none, 'gpt'), 'claude-opus-5-6:high');
  const other = memoryReviewed('codex');
  other.review({ writtenBy: 'anthropic', by: 'openai' });
  assert.equal(reviewerOf(other, 'claude'), 'gpt-6.1-sol:xhigh');
});

test('a misspelt model is said again when its list changes, and --json shows each list', async (t) => {
  const project = await reviewed(t, 'claude');
  const typo = ['--written-by', 'claude-opuss-5-5', '--by'];
  for (const vendor of ['openai', 'google']) {
    const text = await written(project, 'review', ...typo, vendor);
    assert.match(text, /Check: Temrax does not know the model claude-opuss-5-5\./u);
  }
  const known = await written(
    project,
    'review',
    '--written-by',
    'claude-haiku-5-5',
    ...typo.slice(2),
    'openai',
  );
  assert.doesNotMatch(known, /does not know the model/u);
  const { text } = await project.show({}, '--json');
  const { matrix } = JSON.parse(text).workingFolder;
  const own = matrix.pairings.find(
    ({ author }: { author: { model: string | null } }) => author.model === 'claude-opuss-5-5',
  );
  assert.deepEqual([own.reviewer.provider, own.chosenBy], ['google', 'model']);
  const listed = matrix.agents.find(({ provider }: { provider: string }) => provider === 'google');
  assert.equal(listed.writtenBy.model, 'claude-opuss-5-5');
});
