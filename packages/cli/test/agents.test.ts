// `temrax agents`: the reviewer it shows is the one `review run` chooses, it stops only for what
// would block every review, and it neither writes nor shows a key.
import assert from 'node:assert/strict';
import childProcess, { execFileSync, type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  claudeCliProvider,
  geminiApiProvider,
  nativeLauncher,
  responsesApiProvider,
} from '@temrax/router';
import { EXIT } from '../src/outcome.ts';
import type { Computer } from '../src/agents/computer.ts';
import { ADDRESSES, describeAgents } from '../src/agents/matrix.ts';
import type { AgentsReport } from '../src/agents/text.ts';
import { chosenBy, example, makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

const describe = (file: object, computer = READY) =>
  describeAgents(resolveConfig({ project: JSON.stringify(file) }), computer);
const hints = (file: object, computer = READY) =>
  describe(file, computer).hints.map(({ level, code }) => [level, code]);
const blocking = (file: object) => hints(file).filter(([level]) => level === 'blocking');

const gemini = {
  id: 'google-review',
  provider: 'google',
  family: 'gemini',
  model: 'gemini-4-neon',
  effort: 'high',
};
const fable = {
  id: 'claude-second',
  provider: 'anthropic',
  family: 'claude',
  model: 'claude-fable-5-2',
  effort: 'high',
};

/** The manual's file with more reviewers in this order, and a release for each provider. */
function reviewedBy(profiles: readonly string[], familyMode = 'cross-family') {
  const file = example();
  file.models.push(gemini, fable);
  file.router.assignments[0].profiles = profiles;
  file.review.familyMode = familyMode;
  file.security.providerData = ['anthropic', 'google', 'openai'].map((provider) => ({
    ...file.security.providerData[0],
    provider,
  }));
  return file;
}

test('the reviewer shown for each author is the one review run would choose', () => {
  const whole = reviewedBy(['openai-review', 'astra', 'google-review', 'carbon', 'claude-second']);
  whole.models.push(
    { ...whole.models[0], id: 'astra', model: 'gpt-6.3-astra' },
    { ...gemini, id: 'carbon', model: 'gemini-4-carbon' },
  );
  // By the family rule alone: for work of Claude, OpenAI and Google the reviewer and the next one of
  // the same vendor.
  const files = [
    [example(), ['openai-review', undefined], [undefined, undefined], [undefined, undefined]],
    [
      reviewedBy(['openai-review', 'google-review', 'claude-second']),
      ...[
        ['openai-review', undefined],
        ['google-review', undefined],
        ['openai-review', undefined],
      ],
    ],
    [
      reviewedBy(['claude-second', 'claude-author']),
      ...[
        [undefined, undefined],
        ['claude-second', 'claude-author'],
        ['claude-second', 'claude-author'],
      ],
    ],
    [reviewedBy(['claude-author', 'claude-second'], 'single-family')],
    [whole, ['openai-review', 'astra'], ['google-review', 'carbon'], ['openai-review', 'astra']],
  ] as const;
  for (const [file, ...expected] of files) {
    const config = resolveConfig({ project: JSON.stringify(file) });
    const { pairings } = describeAgents(config, READY);
    assert.deepEqual(new Set(pairings.map(({ author }) => author.family)).size, 3);
    for (const [index, family] of ['claude', 'gpt', 'gemini'].entries()) {
      const shown = pairings.find(({ author }) => author.family === family && !author.model)!;
      if (expected[index])
        assert.deepEqual([shown.reviewer?.id, shown.fallback?.id], expected[index], family);
    }
    for (const { agent, author, reviewer, fallback, code } of pairings)
      assert.deepEqual(
        [reviewer?.id, fallback?.id, code],
        chosenBy(config, agent, author),
        author.family,
      );
  }
});

test('only what stops every review is blocking', () => {
  assert.deepEqual(blocking(example()), []);

  const withoutAuthor = example();
  withoutAuthor.models.pop();
  assert.deepEqual(blocking(withoutAuthor), [['blocking', 'author_unknown']]);

  const ownFamily = reviewedBy(['claude-second']);
  ownFamily.models = ownFamily.models.filter(
    (model: { family: string }) => model.family === 'claude',
  );
  assert.deepEqual(blocking(ownFamily), [['blocking', 'no_eligible_profile']]);

  const withoutPolicy = example();
  withoutPolicy.review.familyPolicy = [];
  assert.deepEqual(blocking(withoutPolicy), [['blocking', 'role_without_policy']]);

  const withoutRelease = example();
  delete withoutRelease.security;
  assert.deepEqual(blocking(withoutRelease), [['blocking', 'provider_data_missing']]);

  const otherRelease = example();
  otherRelease.security.providerData[0].operations = ['work'];
  assert.deepEqual(blocking(otherRelease), [['blocking', 'provider_data_unreleased']]);

  // Work of a second writer has no reviewer. Reviews of the first one still run.
  const secondWriter = example();
  secondWriter.models.push({ ...secondWriter.models[0], id: 'codex-author' });
  assert.deepEqual(blocking(secondWriter), []);
  assert.ok(
    hints(secondWriter).some(
      ([level, code]) => level === 'warning' && code === 'no_eligible_profile',
    ),
  );
});

test('a reviewer that the router never starts is shown as nobody, and no setup is written with it', async (t) => {
  const names = ['google', 'openai'].map((provider) => ({
    ...{ provider, name: `TEMRAX_${provider.toUpperCase()}_API_KEY` },
  }));
  const byKey = { route: 'api-first', maxBudgetUsd: 5 };
  const project = makeProject(t, verifyOnly);
  const place = join(project.folder, 'temrax.config.json');
  const setUp = () =>
    project.run('agents', 'apply', '--repository', project.folder, '--setup', 'review');
  /** The same reviewer behind one that starts, each with its release. */
  const behindAnother = (file: ReturnType<typeof example>) => {
    file.models.push(gemini);
    file.router.assignments[0].profiles = ['google-review', 'openai-review'];
    file.security.providerData = ['example', 'google', 'openai'].map((provider) => ({
      ...file.security.providerData[0],
      provider,
    }));
    return file;
  };
  const isChecked = (file: object, code: string) =>
    hints(file).some(([level, name]) => level === 'warning' && name === code);
  const nova = { provider: 'google', family: 'gemini', model: 'gemini-9-nova' };
  for (const [code, model, router] of [
    ['provider_mismatch', { provider: 'google' }],
    ['route_unsupported', { provider: 'example', model: 'example-model' }],
    ['unsupported_profile', { effort: 'extreme' }],
    ['unsupported_profile', { model: 'GPT-6.1-Sol' }],
    ['unsupported_profile', { model: 'gpt 6.1' }],
    ['unsupported_profile', nova],
    ['endpoint_mismatch', { endpoint: 'https://proxy.example.test/v1' }, byKey],
    ['budget_exceeded', { model: 'gpt-example' }, byKey],
  ] as const) {
    const what = JSON.stringify(model);
    const file = example();
    Object.assign(file.models[0], model);
    file.security.providerData[0].provider = file.models[0].provider;
    if (router) Object.assign(file, { credentials: { names } });
    Object.assign(file.router, router);
    const own = describe(file).pairings.find(({ author }) => author.family === 'claude')!;
    assert.deepEqual([own.reviewer?.id, own.code], ['openai-review', code], what);
    assert.deepEqual(blocking(file), [['blocking', code]], what);

    project.write(file);
    const before = readFileSync(place, 'utf8');
    assert.match(
      (await project.show()).text,
      new RegExp(`\\n {2}Anthropic +nobody \\(${code}\\) `, 'u'),
      what,
    );
    assert.equal(JSON.parse((await setUp()).text).refusal, code, what);
    assert.equal(readFileSync(place, 'utf8'), before, what);

    behindAnother(file);
    assert.deepEqual(blocking(file), [], what);
    assert.ok(isChecked(file, code), what);
  }

  // The name of a key is missing. That one a setup writes itself.
  const unnamed = () => {
    const file = example();
    Object.assign(file, { credentials: { names: names.slice(0, 1) } });
    Object.assign(file.router, byKey);
    return file;
  };
  project.write(unnamed());
  assert.match((await project.show()).text, /\n {2}Anthropic +nobody \(key_missing\) /u);
  assert.equal((await setUp()).exit, EXIT.passed);
  assert.deepEqual(JSON.parse(readFileSync(place, 'utf8')).credentials.names, names);
  assert.match((await project.show()).text, /\n {2}Anthropic +gpt-6\.1-sol:xhigh /u);
  const behind = behindAnother(unnamed());
  assert.deepEqual(blocking(behind), []);
  assert.ok(isChecked(behind, 'key_missing'));

  // The address a profile names has to be the one the adapter sends to.
  const file = example();
  Object.assign(file, { credentials: { names } });
  Object.assign(file.router, byKey);
  file.models[0].endpoint = `${ADDRESSES.openai}/`;
  assert.deepEqual(blocking(file), []);
  const transport = () => assert.fail('nothing is sent');
  const adapters = [
    responsesApiProvider({ transport }),
    geminiApiProvider({ transport }),
    claudeCliProvider({
      ...{ billing: 'api', executable: process.execPath, environment: {}, maxBudgetUsd: 1 },
      launch: nativeLauncher({ slot: tmpdir(), codexHome: tmpdir() }).launch,
    }),
  ];
  const plain = (address: string) => address.replace(/\/$/u, '');
  for (const { provider, endpoint } of adapters)
    assert.equal(plain(endpoint!), plain(ADDRESSES[provider]!), provider);
});

test('a second review that cannot run does not stop the first one', () => {
  const file = example();
  file.review.second = { role: 'second-review', tags: ['security'] };
  assert.deepEqual(blocking(file), []);
  assert.ok(hints(file).some((hint) => hint.join() === 'warning,role_without_policy'));
});

test('a QA plan needs a model of Anthropic and a release of its own', () => {
  const file = reviewedBy(['openai-review']);
  file.schemaVersion = 8;
  file.router.assignments.push({ role: 'qa-engineer', profiles: ['claude-second'] });
  file.review.familyPolicy.push({ role: 'qa-engineer', policy: 'any' });
  file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
  assert.deepEqual(blocking(file), [['blocking', 'provider_data_unreleased']]);
  file.security.providerData[0].operations.push('qa');
  assert.deepEqual(blocking(file), []);
  assert.equal(describe(file).setup, 'review-and-qa');
  file.router.assignments[1].profiles = ['openai-review'];
  assert.deepEqual(blocking(file), [['blocking', 'role_unassigned']]);
});

test('what this computer lacks is a warning, and a key it did not look up is unknown', () => {
  const warnings = (file: object, computer: Computer) =>
    hints(file, computer).filter(([level]) => level === 'warning');
  assert.deepEqual(warnings(example(), READY), []);
  assert.deepEqual(warnings(example(), { ...READY, subscriptions: ['google'] }), [
    ['warning', 'subscription_not_personal'],
  ]);
  const withoutCodex = { ...READY, clients: { ...READY.clients, codex: false } };
  assert.deepEqual(warnings(example(), withoutCodex), [['warning', 'route_unsupported']]);

  const api = example();
  api.router.route = 'api-first';
  api.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }] };
  const access = (state: 'set' | 'not_set' | 'unknown') =>
    describe(api, { ...withoutCodex, keys: { TEMRAX_OPENAI_API_KEY: state } }).agents[0]!.access;
  assert.deepEqual(
    (['set', 'not_set', 'unknown'] as const).map(access).map(({ ready, code }) => [ready, code]),
    [
      [true, null],
      [false, 'key_missing'],
      [null, null],
    ],
  );
  // The next step names the vendor of this key. A CI run has nobody who could type one.
  const next = (ci: boolean) =>
    describe(api, { ...withoutCodex, ci, keys: { TEMRAX_OPENAI_API_KEY: 'not_set' } }).hints.find(
      ({ code }) => code === 'key_missing',
    )?.next;
  assert.equal(next(false), 'Run temrax keys set openai in a terminal.');
  assert.equal(next(true), 'Set the variable TEMRAX_OPENAI_API_KEY for this run.');
});

test('without a budget nothing starts over an API key, and the reader sees it before', () => {
  const file = example();
  file.schemaVersion = 9;
  file.router.route = 'api-first';
  file.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }] };
  assert.deepEqual(blocking(file), [['blocking', 'budget_exceeded']]);
  file.router.maxBudgetUsd = 10;
  assert.deepEqual(blocking(file), []);
  // A budget that only warns stops nothing, and on the subscription it does not count.
  Object.assign(file.router, { maxBudgetUsd: 0, budgetPolicy: 'warn' });
  assert.deepEqual(blocking(file), []);
  Object.assign(file.router, { route: 'subscription-only', budgetPolicy: 'stop' });
  assert.deepEqual(blocking(file), []);
});

test('an image checker needs a model of OpenAI and a release for pictures, and no author', () => {
  const file = example();
  file.router.assignments.push({ role: 'image-checker', profiles: ['openai-review'] });
  file.review.familyPolicy.push({ role: 'image-checker', policy: 'any' });
  const codes = () => hints(file).flatMap(([level, code]) => (level === 'warning' ? [code] : []));
  assert.deepEqual(codes(), ['attachments_unreleased']);
  file.security.providerData[0].attachments = true;
  assert.deepEqual(codes(), []);
  assert.deepEqual(blocking(file), []);
  assert.deepEqual(new Set(describe(file).pairings.map(({ agent }) => agent)), new Set(['review']));
  assert.equal(describe(file).agents.find(({ agent }) => agent === 'image-checker')?.duty, 'image');
  file.router.assignments[1].profiles = ['claude-author'];
  assert.ok(codes().includes('route_unsupported'));
});

test('what pays stands in the order the router tries it', () => {
  const payments = (file: object, computer: Computer) =>
    describe(file, computer).agents[0]!.access.payments;
  assert.deepEqual(payments(example(), READY), ['subscription']);

  const api = example();
  api.router.route = 'api-first';
  assert.deepEqual(payments(api, READY), ['api', 'subscription']);
  // Without the mark of the host or without the client there is nothing to switch to.
  assert.deepEqual(payments(api, { ...READY, subscriptions: ['google'] }), ['api']);
  assert.deepEqual(payments(api, { ...READY, clients: { ...READY.clients, codex: false } }), [
    'api',
  ]);
});

test('an agent shows the model tried first and names the others, or each with --all', async (t) => {
  const file = reviewedBy(['openai-review', 'google-review', 'claude-second']);
  const project = makeProject(t, file);
  const { text } = await project.show();
  assert.match(
    text,
    /\n {2}review {2}gpt-6\.1-sol:xhigh .*\n {4}2 more in this order: gemini-4-neon:high, claude-fable-5-2:high\n/u,
  );
  // The table of the reviewers names the next one of the same vendor only.
  assert.match(text, /\n {2}Anthropic +gpt-6\.1-sol:xhigh +-\n/u);
  const all = (await project.show({}, '--all')).text;
  assert.match(
    all,
    /\n {2}review 1 {2}gpt-6\.1-sol:xhigh .*\n {2}review 2 {2}gemini-4-neon:high .*\n {2}review 3 {2}claude-fable-5-2:high /u,
  );
  assert.doesNotMatch(all, /more, tried/u);
  project.write(reviewedBy(['claude-second', 'claude-author']));
  assert.match(
    (await project.show()).text,
    /\n {2}OpenAI +claude-fable-5-2:high +claude-opus-5-6:high\n/u,
  );
});

/** A project that also wrote down who works in its clients. */
function withClientAgents() {
  const file = reviewedBy(['openai-review', 'google-review']);
  file.schemaVersion = 10;
  file.agents = [
    { agent: 'helper', client: 'claude-code', callerModel: true, profiles: ['claude-second'] },
    { agent: 'note-taker', client: 'codex', profiles: ['openai-review'] },
    { agent: 'implementer-risk', client: 'codex', profiles: ['openai-review'] },
    { agent: 'architect', client: 'claude-code', profiles: ['claude-second', 'claude-author'] },
    { agent: 'architect', client: 'antigravity', profiles: ['google-review'] },
  ];
  return file;
}

test('the matrix joins the agents of the clients and of Temrax, in the order of the work', () => {
  const file = withClientAgents();
  const { matrix, ...decided } = describe(file);
  assert.deepEqual(
    matrix.map(({ agent, set }) => [
      agent,
      Object.entries(set).map(([at, choice]) => [
        at,
        choice.callerModel,
        choice.profiles.map(({ id }) => id),
      ]),
    ]),
    [
      [
        'architect',
        [
          ['claude-code', false, ['claude-second', 'claude-author']],
          ['antigravity', false, ['google-review']],
        ],
      ],
      ['implementer-risk', [['codex', false, ['openai-review']]]],
      ['helper', [['claude-code', true, ['claude-second']]]],
      ['review', [['temrax', false, ['openai-review', 'google-review']]]],
      ['note-taker', [['codex', false, ['openai-review']]]],
    ],
  );
  // A statement only: every answer beside the matrix is the one without these agents, also with a
  // profile that no other agent has.
  const helper = { agent: 'helper', client: 'codex', profiles: ['openai-small'] };
  const own = { ...example(), schemaVersion: 10, agents: [helper] };
  own.models.push({ ...own.models[0], id: 'openai-small', effort: 'low' });
  const { matrix: _with, ...stated } = describe(own);
  const { matrix: _without, ...plain } = describe({ ...own, agents: undefined });
  assert.deepEqual(stated, plain);
  delete file.agents;
  const { matrix: routed, ...before } = describe(file);
  assert.deepEqual(decided, before);
  assert.deepEqual(
    routed.map(({ agent }) => agent),
    ['review'],
  );
});

test('the section agents changes no other answer, also beside plans and lists for authors', () => {
  const file = reviewedBy(['openai-review', 'google-review']);
  file.schemaVersion = 10;
  file.router.assignments.push({ role: 'qa-engineer', profiles: ['claude-second'] });
  file.review.familyPolicy.push({ role: 'qa-engineer', policy: 'any' });
  file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
  file.review.writtenBy = [{ role: 'review', family: 'claude', profiles: ['google-review'] }];
  const { matrix, ...plain } = describe(file);
  file.agents = [
    { agent: 'architect', client: 'codex', profiles: ['google-review', 'claude-second'] },
    { agent: 'helper', client: 'claude-code', callerModel: true },
  ];
  const { matrix: stated, ...decided } = describe(file);
  assert.deepEqual(decided, plain);
  assert.equal(stated.length, matrix.length + 2);
});

test('the first word of a name that says something decides its place', () => {
  const file = example();
  // The last one has no such word, so its job decides. An agent of a client like that stands at the end.
  const names = [
    ...['image-checker', 'qa-engineer', 'co-author', 'harness-architect', 'second-review'],
    'security',
  ];
  file.schemaVersion = 10;
  file.router.assignments = names.map((role) => ({ role, profiles: ['openai-review'] }));
  file.review.familyPolicy = [];
  delete file.review.required;
  file.agents = [
    ...['note-taker', 'define-author', 'runner-x', 'architect', 'helper-review', 'advisor'],
    ...['work-y', 'implementer-z', 'coder', 'senior-architect', 'helper-architect'],
  ].map((agent) => ({
    ...{ agent, client: 'codex', profiles: ['openai-review'] },
  }));
  assert.deepEqual(
    describe(file).matrix.map(({ agent }) => agent),
    [
      'architect',
      'senior-architect',
      'define-author',
      'harness-architect',
      'qa-engineer',
      'work-y',
      'implementer-z',
      'advisor',
      'co-author',
      'helper-review',
      'helper-architect',
      'runner-x',
      'second-review',
      'security',
      'image-checker',
      'note-taker',
      'coder',
    ],
  );
  // One that plans tests stands with QA, whatever its name is.
  file.review.familyPolicy = [{ role: 'security', policy: 'any' }];
  file.qa = { required: [{ role: 'security', paths: 'repository' }] };
  const placed = describe(file).matrix.map(({ agent }) => agent);
  assert.equal(placed.indexOf('security'), placed.indexOf('qa-engineer') + 1);
});

test('the table shows each client beside Temrax, and a file without such agents looks as before', async (t) => {
  const file = withClientAgents();
  const project = makeProject(t, file);
  const { text } = await project.show();
  assert.match(text, /\n {2}Agent +Claude Code +Codex +Antigravity +Smart API Router\n/u);
  assert.match(
    text,
    /\n {2}Cross-model review\n {2}Work written by +Reviewed by +If unavailable\n/u,
  );
  assert.match(text, /\n {2}architect +claude-fable-5-2:high \(\+1\) +- +gemini-4-neon:high +-\n/u);
  // The rows and the answer for programs stand in the order of the work.
  const order = describe(file).matrix.map(({ agent }) => agent);
  const rows = order.map((agent) => text.indexOf(`\n  ${agent} `));
  assert.ok(rows[0]! > 0);
  assert.deepEqual(
    rows,
    rows.toSorted((one, other) => one - other),
  );
  const inJson = JSON.parse((await project.show({}, '--json')).text).workingFolder;
  assert.deepEqual(
    inJson.matrix.matrix.map(({ agent }: { agent: string }) => agent),
    order,
  );
  assert.match(text, /\n {2}helper +model of the caller \(\+1\) +- +- +-\n/u);
  assert.match(text, /\n {2}review +- +- +- +gpt-6\.1-sol:xhigh \(\+1\)\n/u);
  assert.match(text, /Temrax neither starts nor checks it\./u);
  const all = (await project.show({}, '--all')).text;
  assert.match(all, /\n {2}helper +model of the caller .*\n +claude-fable-5-2:high\n/u);
  assert.doesNotMatch(all, /\(\+1\)/u);

  // With --json every profile stands there, and without the field the other answers are the same.
  project.write({ ...file, agents: undefined });
  const { inEffect, workingFolder } = JSON.parse(
    (await project.show({}, '--json')).text,
  ) as AgentsReport;
  assert.ok(inEffect.state === 'read' && workingFolder.state === 'read');
  const { matrix: stated, ...decided } = inEffect.matrix;
  const { matrix: routed, ...plain } = workingFolder.matrix;
  assert.deepEqual(decided, plain);
  const { agents: _, ...unsaid } = file;
  const settings = (value: object) => resolveConfig({ project: JSON.stringify(value) });
  assert.deepEqual(
    { ...settings(file), agents: undefined },
    { ...settings(unsaid), agents: undefined },
  );
  for (const name of ['agents', 'pairings', 'shares', 'limits', 'hints'])
    assert.ok(Object.hasOwn(plain, name), name);
  assert.deepEqual(
    stated
      .find(({ agent }) => agent === 'architect')
      ?.set['claude-code']?.profiles.map(({ id }) => id),
    ['claude-second', 'claude-author'],
  );
  assert.deepEqual(
    routed.map(({ agent }) => agent),
    ['review'],
  );

  file.agents.push({ agent: 'review', client: 'codex', profiles: ['openai-review'] });
  project.write(file);
  assert.match(
    (await project.show()).text,
    /\(agent_routed\)\n {4}Next: .* Set its models in router\.assignments only\./u,
  );
  delete file.agents;
  project.write(file);
  assert.doesNotMatch(
    (await project.show()).text.split('In the working folder')[1]!,
    /Smart API Router/u,
  );
});

test('an agent of a client names a profile of the file', () => {
  const file = withClientAgents();
  file.agents[0].profiles = ['nobody'];
  assert.throws(() => describe(file), { code: 'invalid_reference' });
});

test('a model without a price, a wrong effort, a short limit and a gap in the paths are named', () => {
  const file = example();
  Object.assign(file.models[0], { model: 'gpt-example', effort: 'xhigh' });
  file.router.timeoutMs = 300_000;
  file.review.required[0].paths = ['src/'];
  const codes = (value: object) => hints(value).filter(([level]) => level === 'warning');
  assert.deepEqual(codes(file), [
    ['warning', null],
    ['warning', 'time_limit_exceeded'],
    ['warning', null],
  ]);
  // Over a key the router needs a price, also where the budget only warns.
  file.schemaVersion = 9;
  Object.assign(file.router, { route: 'api-first', maxBudgetUsd: 5, budgetPolicy: 'warn' });
  file.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }] };
  assert.deepEqual(blocking(file), [['blocking', 'budget_exceeded']]);
});

test('the main branch and the working folder are shown apart, whatever the branch is called', async (t) => {
  const project = makeProject(t, verifyOnly);
  const fresh = await project.show();
  assert.equal(fresh.exit, EXIT.passed);
  assert.match(
    fresh.text,
    /^In effect on origin\/trunk \([0-9a-f]{12}, as last fetched\):\n {2}Verify only/u,
  );
  assert.match(fresh.text, /In the working folder \([0-9a-f]{12}\): the same\./u);

  project.write(example());
  const changed = await project.show();
  assert.equal(changed.exit, EXIT.passed);
  // Model and effort stand as one word right behind the agent.
  assert.match(
    changed.text,
    /not in effect \([0-9a-f]{12}\):[\s\S]*\n {2}review {2}gpt-6\.1-sol:xhigh {2}/u,
  );

  const { exit, text } = await project.show({}, '--json');
  const report = JSON.parse(text) as AgentsReport;
  assert.equal(exit, EXIT.passed);
  assert.equal(report.inEffect.branch, 'origin/trunk');
  assert.equal(report.inEffect.state === 'read' && report.inEffect.matrix.setup, 'verify');
  assert.equal(
    report.workingFolder.state === 'read' && report.workingFolder.matrix.setup,
    'review',
  );
  assert.equal(report.workingFolder.agentsDiffer, true);
});

test('a file Temrax does not accept stops, and a main branch Git has no record of is unknown', async (t) => {
  const project = makeProject(t, verifyOnly);
  project.recordMain('--delete');
  const before = JSON.parse((await project.show({}, '--json')).text) as AgentsReport;
  assert.equal(before.inEffect.state, 'unknown');
  assert.equal(before.inEffect.branch, null);
  assert.equal(before.exit, EXIT.passed);

  project.recordMain('--auto');
  project.write({ ...verifyOnly, reviews: true });
  const refused = await project.show();
  assert.equal(refused.exit, EXIT.domainBlocked);
  assert.match(
    refused.text,
    /Temrax does not accept temrax\.config\.json\. reviews is an unknown key \(try review\)\. \(invalid_document\)/u,
  );
});

test('no value of a key and nothing from the key file is shown, and nothing is written', async (t) => {
  const file = example();
  file.router.route = 'api-first';
  file.credentials = {
    names: [
      { provider: 'openai', name: 'TEMRAX_EXAMPLE_ONE' },
      { provider: 'anthropic', name: 'TEMRAX_EXAMPLE_TWO' },
    ],
  };
  const project = makeProject(t, file);
  writeFileSync(
    join(project.home, '.temrax', 'keys.env'),
    'TEMRAX_EXAMPLE_TWO=invented-file-value-never-real\n',
  );
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', project.folder, ...args], { encoding: 'utf8' });
  const status = () => git('status', '--porcelain', '--ignored');
  const refs = git('for-each-ref');
  // It starts Git and no client, also when it finds one.
  const clients = join(project.root, 'clients');
  mkdirSync(clients);
  for (const name of ['claude', 'codex', 'agy'])
    writeFileSync(join(clients, process.platform === 'win32' ? `${name}.exe` : name), '', {
      mode: 0o755,
    });
  const PATH = clients + delimiter + process.env.PATH;
  const starts = channel('child_process');
  const children: ChildProcess[] = [];
  const capture = (event: unknown) =>
    void children.push((event as { process: ChildProcess }).process);
  starts.subscribe(capture);
  t.after(() => starts.unsubscribe(capture));
  // That channel does not see a start that waits for its end.
  const waiting = (['spawnSync', 'execFileSync', 'execSync'] as const).map((name) =>
    t.mock.method(childProcess, name),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const options of [[], ['--all'], ['--json']]) {
    const { text } = await project.show(
      { PATH, TEMRAX_EXAMPLE_ONE: 'invented-shell-value-never-real' },
      ...options,
    );
    assert.doesNotMatch(text, /never-real/u);
    assert.match(text, /TEMRAX_EXAMPLE_ONE/u);
  }
  const started = waiting.flatMap(({ mock }) =>
    mock.calls.map((call) => String(call.arguments[0])),
  );
  const programs = new Set(
    [...children.map(({ spawnfile }) => spawnfile), ...started].map((program) =>
      basename(program).toLowerCase(),
    ),
  );
  assert.deepEqual([...programs], [basename(gitPath()).toLowerCase()]);
  const { computer } = JSON.parse(project.lines.at(-1)!) as AgentsReport;
  assert.deepEqual(computer.keys, { TEMRAX_EXAMPLE_ONE: 'set', TEMRAX_EXAMPLE_TWO: 'unknown' });
  assert.deepEqual(computer.clients, { claude: true, codex: true, agy: true });
  assert.equal(status(), '');
  assert.equal(git('for-each-ref'), refs);
});
