// What `temrax agents` says in states that are not the usual one: whatever the file alone makes
// impossible is shown before the first review, and nothing that runs is called stopped.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { MODEL_PATTERN } from '../../router/src/types.ts';
import { readComputer } from '../src/agents/computer.ts';
import { MODEL_FORM } from '../src/agents/hints.ts';
import { describeAgents } from '../src/agents/matrix.ts';
import { EXIT } from '../src/outcome.ts';
import { chosenBy, example, makeProject, READY, verifyOnly } from './support/agents-world.ts';

const describe = (file: object, computer = READY) =>
  describeAgents(resolveConfig({ project: JSON.stringify(file) }), computer);
const hints = (file: object, computer = READY) =>
  describe(file, computer).hints.map(({ level, code }) => `${level} ${code}`);
const blocking = (file: object) => hints(file).filter((hint) => hint.startsWith('blocking'));
/** What stands behind each author: \`<agent> <family or model>: <reviewer> <code>\`. */
const rows = (file: object) =>
  describe(file).pairings.map(
    ({ agent, author, reviewer, code }) =>
      `${agent} ${author.model ?? author.family}: ${reviewer?.id ?? 'nobody'} ${code}`,
  );

const profile = (id: string, provider: string, family: string, model: string, effort = 'high') => ({
  ...{ id, provider, family, model, effort },
});
const neon = profile('neon', 'google', 'gemini', 'gemini-4-neon');
const fable = profile('fable', 'anthropic', 'claude', 'claude-fable-5-2');
const astra = profile('astra', 'openai', 'gpt', 'gpt-6.3-astra');
/** The manual's file with these further profiles, each vendor released for a review and a plan. */
function withProfiles(...more: object[]) {
  const file = example();
  file.models.push(...more);
  file.security.providerData = ['anthropic', 'google', 'openai'].map((provider) => ({
    ...{ provider, operations: ['review', 'qa'], sides: ['base', 'candidate'], attachments: false },
  }));
  return file;
}
type File = ReturnType<typeof example>;
const assign = (file: File, role: string, profiles: readonly string[], policy: string) => {
  file.router.assignments.push({ role, profiles });
  file.review.familyPolicy.push({ role, policy });
};
const keys = (...providers: string[]) => ({
  names: providers.map((provider) => ({ provider, name: `TEMRAX_${provider.toUpperCase()}_KEY` })),
});

test('one family that reviews itself is no dead end for the models that write', () => {
  const file = withProfiles(fable);
  file.models = [fable];
  file.router.assignments[0].profiles = ['fable'];
  file.review.familyMode = 'single-family';
  const config = resolveConfig({ project: JSON.stringify(file) });
  const { pairings } = describeAgents(config, READY);
  // Any other model of the family is reviewed. Only the reviewer cannot review its own work.
  assert.deepEqual(rows(file).slice(0, 2), [
    'review claude: fable null',
    'review claude-fable-5-2: nobody no_eligible_profile',
  ]);
  for (const { agent, author, reviewer, fallback, code } of pairings)
    assert.deepEqual([reviewer?.id, fallback?.id, code], chosenBy(config, agent, author));
  assert.deepEqual(blocking(file), []);
  // Of two that review each other's work each stands for the other one.
  const both = structuredClone(file);
  both.models.push({ ...fable, id: 'opus', model: 'claude-opus-5-5' });
  both.router.assignments[0].profiles = ['opus', 'fable'];
  const pair = resolveConfig({ project: JSON.stringify(both) });
  for (const [model, reviewer] of [
    ['claude-opus-5-5', 'fable'],
    ['claude-fable-5-2', 'opus'],
  ] as const) {
    const author = { provider: 'anthropic', family: 'claude', model, named: true } as const;
    assert.deepEqual(chosenBy(pair, 'review', author), [reviewer, undefined, null], model);
  }
  assert.ok(rows(both).some((row) => row.startsWith('review claude-opus-5-5: fable ')));
  assert.ok(rows(both).some((row) => row.startsWith('review claude-fable-5-2: opus ')));
  // The way out of a missing reviewer is none that this mode refuses.
  file.router.assignments[0].profiles = ['fable'];
  file.models.push(neon);
  assert.ok(!describe(file).hints.some(({ next }) => next.includes('agents apply')));
});

test('a second review runs only behind a first one that can', () => {
  const file = withProfiles(neon);
  assign(file, 'second-review', ['neon', 'openai-review'], 'other-model');
  file.review.second = { role: 'second-review', tags: ['security'] };
  assert.ok(rows(file).includes('second-review claude: neon null'));
  assert.deepEqual(blocking(file), []);
  // Work of OpenAI has nobody. No setup takes a file like this one, so none is advised.
  const isAdvised = (value: File) =>
    describe(value).hints.some(({ next }) => next.includes('agents apply'));
  assert.equal(isAdvised(withProfiles(neon)), true);
  assert.equal(isAdvised(file), false);

  file.security.providerData = file.security.providerData.slice(0, 2);
  assert.deepEqual(
    rows(file).filter((row) => row.startsWith('second-review')),
    ['claude', 'gpt', 'gemini'].map(
      (family) => `second-review ${family}: nobody first_review_missing`,
    ),
  );
  assert.deepEqual(blocking(file), ['blocking provider_data_unreleased']);

  // With two first agents the file does not say which one comes first.
  const two = withProfiles(neon, fable);
  assign(two, 'extra', ['neon'], 'other-family');
  assign(two, 'second-review', ['fable'], 'other-model');
  two.review.second = file.review.second;
  two.review.required.push({ role: 'extra', paths: 'repository' });
  assert.ok(rows(two).includes('second-review claude: nobody first_review_missing'));
  assert.deepEqual(blocking(two), []);
  two.review.second.tags = [];
  assert.equal(isAdvised(two), false);

  // An agent that waits for another one reviews nothing when it is alone.
  const alone = withProfiles();
  alone.review.familyPolicy[0].policy = 'other-model';
  assert.deepEqual(blocking(alone), ['blocking first_review_missing']);
});

test('what the file refuses over an API key or by its form is refused before the first review', () => {
  const byKey = (file: File, ...providers: string[]) => {
    Object.assign(file.router, { route: 'api-first', maxBudgetUsd: 5 });
    file.credentials = keys(...providers);
    return file;
  };
  const unnamed = byKey(withProfiles(), 'google');
  assert.equal(rows(unnamed)[0], 'review claude: openai-review key_missing');
  const [stop, ...rest] = describe(unnamed).hints.filter(({ code }) => code === 'key_missing');
  assert.equal(stop?.level, 'blocking');
  assert.match(stop!.cause, /The file names no key of OpenAI\./u);
  assert.match(stop!.next, /Name the key of openai in credentials\.names/u);
  assert.deepEqual(rest, []);
  assert.equal(rows(byKey(withProfiles(), 'openai'))[0], 'review claude: openai-review null');

  for (const model of ['GPT-6.1-Sol', 'gpt 6.1', '-gpt']) {
    const file = withProfiles();
    file.models[0].model = model;
    assert.equal(rows(file)[0], 'review claude: openai-review unsupported_profile', model);
    assert.deepEqual(blocking(file), ['blocking unsupported_profile'], model);
  }
  assert.equal(String(MODEL_FORM), String(MODEL_PATTERN));

  // A budget that only warns stops no model with a known price.
  const warns = byKey(withProfiles(), 'openai');
  Object.assign(warns, { schemaVersion: 9 });
  Object.assign(warns.router, { maxBudgetUsd: 0, budgetPolicy: 'warn' });
  assert.equal(rows(warns)[0], 'review claude: openai-review null');

  const half = withProfiles();
  half.security.providerData[2].sides = ['base'];
  assert.equal(rows(half)[0], 'review claude: openai-review view_incomplete');
  assert.match(describe(half).hints[0]!.next, /Add "candidate" to the sides of openai/u);
  assert.deepEqual(blocking(half), ['blocking view_incomplete']);
});

test('what the router checks ahead for the next model stops the first one too', () => {
  const first = (next: object, change: (file: File) => void = () => {}) => {
    const file = withProfiles(next);
    file.router.assignments[0].profiles = ['openai-review', 'astra'];
    change(file);
    const { reviewer, fallback, code } = describe(file).pairings[0]!;
    return [reviewer?.id, fallback?.id, code];
  };
  const byKey = (file: File) => {
    Object.assign(file.router, { route: 'api-first', maxBudgetUsd: 5 });
    file.credentials = keys('openai');
  };
  assert.deepEqual(first(astra), ['openai-review', 'astra', null]);
  assert.deepEqual(first({ ...astra, model: 'gemini-4-neon' }), [
    ...['openai-review', 'astra', 'provider_mismatch'],
  ]);
  const elsewhere = { ...astra, endpoint: 'https://proxy.example.test/v1' };
  assert.deepEqual(first(elsewhere, byKey), ['openai-review', 'astra', 'endpoint_mismatch']);
  // An effort is looked at only when the next model has its turn.
  assert.deepEqual(first({ ...astra, effort: 'extreme' }), ['openai-review', 'astra', null]);
});

test('one of two agents for plans that cannot write is no reason to stop', () => {
  const planned = (one: object, other: object) => {
    const file = withProfiles(one, other);
    file.schemaVersion = 8;
    assign(file, 'plan', ['fable'], 'any');
    assign(file, 'more', ['other', 'fable'], 'any');
    file.qa = { required: ['plan', 'more'].map((role) => ({ role, paths: 'repository' })) };
    return file;
  };
  const broken = { ...fable, effort: 'extreme' };
  const file = planned(fable, { ...fable, id: 'other' });
  assert.deepEqual(blocking(file), []);
  // A plan takes the first model alone, and its agent reviews nothing.
  assert.deepEqual(
    describe(file).agents.map(({ agent, id }) => `${agent} ${id}`),
    ['review openai-review', 'plan fable', 'more other'],
  );
  assert.ok(rows(file).every((row) => row.startsWith('review ')));

  const warnings = (value: File) => hints(value).filter((hint) => hint.startsWith('warning'));
  assert.deepEqual(warnings(planned(fable, { ...broken, id: 'other' })), [
    'warning unsupported_profile',
  ]);
  assert.deepEqual(warnings(planned(fable, { ...astra, id: 'other' })), [
    'warning role_unassigned',
  ]);
  assert.deepEqual(blocking(planned(broken, { ...broken, id: 'other' })), [
    ...['blocking unsupported_profile', 'blocking unsupported_profile'],
  ]);
  assert.deepEqual(blocking(planned(broken, { ...astra, id: 'other' })).toSorted(), [
    ...['blocking role_unassigned', 'blocking unsupported_profile'],
  ]);
});

test('reviewers by hand are shown while nothing is required, and who writes stands first', () => {
  const file = withProfiles(profile('writer', 'google', 'gemini', 'gemini-4-carbon'));
  file.models = file.models.filter(({ id }: { id: string }) => id !== 'claude-author');
  assert.deepEqual(rows(file)[0], 'review gemini: openai-review null');
  delete file.review.required;
  assert.equal(describe(file).setup, 'verify');
  assert.deepEqual(rows(file)[0], 'review gemini: openai-review null');
  // A list for an author under the usual name of a second review hides nobody.
  const usual = 'second-review';
  assign(file, usual, ['openai-review'], 'other-family');
  file.schemaVersion = 10;
  file.review.writtenBy = [{ role: usual, family: 'gemini', profiles: ['openai-review'] }];
  for (const agent of ['review', usual])
    assert.ok(rows(file).includes(`${agent} gemini: openai-review null`), rows(file).join('\n'));
});

test('the text says when a second review comes, hides what cannot run and lets no name draw lines', async (t) => {
  const file = withProfiles(neon, fable, astra);
  file.router.assignments[0].profiles = ['openai-review', 'astra', 'neon'];
  file.security.providerData[2].exclude = ['secrets/**'];
  assign(file, 'second-review', ['neon'], 'other-model');
  file.review.second = { role: 'second-review', tags: ['security', 'money'] };
  file.router.timeoutMs = 20_000;
  const project = makeProject(t, file);
  const { text } = await project.show();
  assert.match(text, /\n {2}second-review {2}\S+ +reviews changes tagged security, money {2}/u);
  assert.match(text, /\n {4}2 more in this order: gpt-6\.3-astra:high, gemini-4-neon:high\n/u);
  assert.match(text, /\n {2}Each job: at most 0\.3 minutes\.\n/u);
  assert.match(text, /\n {2}OpenAI +review, qa +base and candidate, without secrets\/\*\* +no\n/u);
  // No setup covers this file, so no hint sends its owner to one.
  assert.doesNotMatch(text, /Next: .*agents apply/u);

  file.security.providerData = file.security.providerData.slice(0, 2);
  project.write(file);
  const unreleased = (await project.show()).text;
  assert.match(unreleased, /nobody \(provider_data_unreleased\) +- +review\n/u);
  // The second review waits for the first one.
  assert.match(unreleased, /nobody \(first_review_missing\) +- +second-review\n/u);

  const drawn = 'gpt-6.1-sol\n  OpenAI  everybody\u001b[2J';
  file.models[0].model = drawn;
  project.write(file);
  const shown = (await project.show()).text;
  assert.doesNotMatch(shown, /\n {2}OpenAI {2}everybody|\u001b/u);
  assert.match(shown, /gpt-6\.1-sol\? {2}OpenAI {2}everybody\?\[2J/u);
});

test('the text says STOPS for what ends every review, and Check for what another reviewer makes up for', async (t) => {
  const project = makeProject(t, example());
  const file = withProfiles(neon);
  file.models[0].effort = 'extreme';
  file.mergeGovernance.gate.effectLevel = 'observing';
  project.write(file);
  const stopped = await project.show();
  // The main branch is right. The file in the working folder is not.
  assert.equal(stopped.exit, EXIT.domainBlocked);
  assert.match(stopped.text, /\n {2}STOPS: .* \(unsupported_profile\)\n {4}Next: /u);
  assert.match(stopped.text, /\n {2}Check: .* \(delivery_mode\)\n {4}Next: /u);

  file.router.assignments[0].profiles.push('neon');
  file.mergeGovernance.gate.effectLevel = 'required';
  project.write(file);
  const checked = await project.show();
  assert.equal(checked.exit, EXIT.passed);
  assert.match(checked.text, /\n {2}Check: .* \(unsupported_profile\)\n {4}Next: /u);
  assert.doesNotMatch(checked.text, /STOPS|delivery_mode/u);

  // Nobody reviews the work of a second writer, and that of the first one still has its reviewer.
  const second = example();
  second.models.push({ ...second.models[0], id: 'codex-author' });
  project.write(second);
  const served = await project.show();
  assert.equal(served.exit, EXIT.passed);
  assert.match(served.text, /\n {2}Check: .* \(no_eligible_profile\)\n {4}Next: /u);
  assert.doesNotMatch(served.text, /STOPS/u);

  // No agent can write a QA plan.
  file.models[0].effort = 'high';
  file.schemaVersion = 8;
  assign(file, 'qa-engineer', ['openai-review'], 'any');
  file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
  project.write(file);
  const planless = await project.show();
  assert.equal(planless.exit, EXIT.domainBlocked);
  assert.match(planless.text, /\n {2}STOPS: .* \(role_unassigned\)\n {4}Next: /u);
});

test('a release without the side that a job reads is no release for it', async (t) => {
  const withSides = (provider: string, sides: readonly string[]) => {
    const file = withProfiles(fable);
    file.schemaVersion = 8;
    assign(file, 'qa-engineer', ['fable'], 'any');
    file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
    file.security.providerData.find(
      (entry: { provider: string }) => entry.provider === provider,
    ).sides = sides;
    return file;
  };
  const project = makeProject(t, withSides('anthropic', ['base']));
  assert.doesNotMatch((await project.show()).text, /STOPS|view_incomplete/u);
  for (const [provider, side, missing, result] of [
    ['anthropic', 'candidate', 'base', 'no plan can be written'],
    ['openai', 'candidate', 'base', 'the gate counts no review of a changed file'],
    ['openai', 'base', 'candidate', 'a review sees no change and is refused'],
  ] as const) {
    project.write(withSides(provider, [side]));
    const { exit, text } = await project.show();
    assert.equal(exit, EXIT.domainBlocked, provider);
    const [, cause, next] = /\n {2}STOPS: (.*) \(view_incomplete\)\n {4}Next: (.*)\n/u.exec(text)!;
    assert.ok(cause!.endsWith(` may receive the ${side} alone, so ${result}.`), cause);
    assert.match(next!, new RegExp(`^Add "${missing}" to the sides of ${provider} `, 'u'));
  }
});

test('a name from the file is one word of a printed command', () => {
  const file = withProfiles(neon);
  file.schemaVersion = 10;
  for (const [index, model] of ["it's new", 'x $(echo HIT)'].entries()) {
    file.models.push(profile(`own-${index}`, 'openai', 'gpt', model));
    file.review.writtenBy = [
      ...(file.review.writtenBy ?? []),
      { role: 'review', model, profiles: ['openai-review'] },
    ];
  }
  const said = describe(file).hints.map(({ next }) => next);
  assert.ok(
    said.some((next) => next.includes(`--written-by "it's new" --by `)),
    said.join('\n'),
  );
  assert.ok(
    said.some((next) => next.includes('--written-by <model> --by ')),
    said.join('\n'),
  );
});

test('the main branch counts for the exit code, and the line ends of the file do not count', async (t) => {
  const refused = makeProject(t, { ...verifyOnly, reviews: true });
  refused.write(verifyOnly);
  assert.equal((await refused.show()).exit, EXIT.domainBlocked);
  const stopped = example();
  delete stopped.security;
  const blocked = makeProject(t, stopped);
  blocked.write(example());
  assert.equal((await blocked.show()).exit, EXIT.domainBlocked);

  const project = makeProject(t, example());
  const place = join(project.folder, 'temrax.config.json');
  writeFileSync(place, readFileSync(place, 'utf8').replaceAll('\n', '\r\n'));
  assert.match((await project.show()).text, /In the working folder \([0-9a-f]{12}\): the same\./u);
  // Another file can mean the same.
  project.write({ ...example(), execution: { slots: { load: 3, lanes: 1 } } });
  assert.match((await project.show()).text, /: the file differs, the agents are the same\./u);
});

test('the hints of a computer fit this computer', async (t) => {
  const file = withProfiles(profile('worker', 'openai', 'gpt', 'gpt-6.3-astra', 'xhigh'));
  file.models[0].effort = 'high';
  file.router.timeoutMs = 300_000;
  file.router.assignments.push({ role: 'work-codex', profiles: ['worker'] });
  file.work = { roles: ['work-codex'] };
  // Only a review or a plan is timed here.
  const isShort = () => hints(file).includes('warning time_limit_exceeded');
  assert.equal(isShort(), false);
  file.models[0].effort = 'xhigh';
  assert.equal(isShort(), true);

  const next = (computer: typeof READY) =>
    describe(example(), computer).hints.find(({ code }) => code === 'subscription_not_personal')!;
  // The mark names every provider at once.
  assert.match(
    next({ ...READY, subscriptions: ['google'] }).next,
    /mark-personal --subscription "google,openai" once/u,
  );
  const ci = next({ ...READY, subscriptions: [], ci: true });
  assert.match(ci.cause, /This is a CI run/u);
  assert.doesNotMatch(ci.next, /mark-personal/u);

  const { host } = makeProject(t, verifyOnly);
  const blank = {
    ...host,
    environment: { ...host.environment, TEMRAX_ONE: '  ', TEMRAX_TWO: 'x' },
  };
  assert.deepEqual((await readComputer(blank, ['TEMRAX_ONE', 'TEMRAX_TWO'])).keys, {
    TEMRAX_ONE: 'not_set',
    TEMRAX_TWO: 'set',
  });
});
