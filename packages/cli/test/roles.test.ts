// `temrax roles`: the reviewer it shows is the one `review run` chooses, it stops only for what
// would block every review, and it neither writes nor shows a key.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { assignReview } from '@temrax/review';
import { candidate, inputOf } from '../../review/test/support/world.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { jobProfiles } from '../src/review.ts';
import type { Computer } from '../src/roles/computer.ts';
import { describeRoles } from '../src/roles/matrix.ts';
import type { RolesReport } from '../src/roles/text.ts';
import { gitPath, makeHost } from './support/world.ts';

const manual = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
/** The file the manual gives a user: Claude Code writes and Codex reviews. */
const example = () =>
  JSON.parse(/## Turn on review[\s\S]*?```json\r?\n([\s\S]*?)```/u.exec(manual)![1]!);

const READY: Computer = {
  clients: { claude: true, codex: true, agy: true },
  subscriptions: ['anthropic', 'google', 'openai'],
  ci: false,
  keys: { TEMRAX_OPENAI_API_KEY: 'set' },
};
const describe = (file: object, computer = READY) =>
  describeRoles(resolveConfig({ project: JSON.stringify(file) }), computer);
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

/** The manual's file with more reviewers, tried in this order, and a release for each provider. */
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
  const files = [
    example(),
    reviewedBy(['openai-review', 'google-review', 'claude-second']),
    reviewedBy(['claude-second', 'claude-author']),
    reviewedBy(['claude-author', 'claude-second'], 'single-family'),
  ];
  for (const file of files) {
    const config = resolveConfig({ project: JSON.stringify(file) });
    const { pairings } = describeRoles(config, READY);
    assert.deepEqual(new Set(pairings.map(({ author }) => author.family)).size, 3);
    for (const { author, reviewer, fallback, code } of pairings) {
      const { family } = author;
      const known = config.models.find((profile) => profile.family === family)?.model;
      const model = author.model ?? known ?? 'example-model';
      const answer = assignReview(
        inputOf({
          role: 'review',
          authors: { candidate, entries: [{ kind: 'author', family, model }] },
        }),
        config,
      );
      const chosen = answer.status === 'assigned' ? jobProfiles(answer.eligible, null) : [];
      assert.deepEqual(
        [reviewer?.id, fallback?.id, code],
        [chosen[0]?.id, chosen[1]?.id, answer.status === 'blocked' ? answer.reason.code : null],
        `${family} ${model}`,
      );
    }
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
    describe(api, { ...withoutCodex, keys: { TEMRAX_OPENAI_API_KEY: state } }).roles[0]!.access;
  assert.deepEqual(
    (['set', 'not_set', 'unknown'] as const).map(access).map(({ ready, code }) => [ready, code]),
    [
      [true, null],
      [false, 'key_missing'],
      [null, null],
    ],
  );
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
  file.router.route = 'api-first';
  file.router.maxBudgetUsd = 5;
  assert.ok(codes(file).some(([, code]) => code === 'budget'));

  const wrongEffort = example();
  wrongEffort.models[0].effort = 'extreme';
  assert.deepEqual(codes(wrongEffort), [['warning', 'unsupported_profile']]);
});

/** A clone whose main branch is `trunk`, with the given file on it. */
function makeProject(t: TestContext, file: object) {
  const world = makeHost(t, ['openai']);
  const origin = join(world.root, 'origin.git');
  const folder = join(world.root, 'project');
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      ['-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', ...args],
      {
        stdio: 'pipe',
      },
    );
  git('init', '--quiet', '--initial-branch', 'trunk', folder);
  const write = (value: object) =>
    writeFileSync(join(folder, 'temrax.config.json'), JSON.stringify(value, null, 2) + '\n');
  write(file);
  git('-C', folder, 'add', '--all');
  git('-C', folder, 'commit', '--quiet', '--message', 'start');
  git('clone', '--quiet', '--bare', folder, origin);
  git('-C', folder, 'remote', 'add', 'origin', origin);
  git('-C', folder, 'fetch', '--quiet');
  // Newer versions of Git record the main branch on the first fetch, older ones on request.
  const recordMain = (option: '--auto' | '--delete') =>
    git('-C', folder, 'remote', 'set-head', 'origin', option);
  recordMain('--auto');
  const show = async (environment: Record<string, string> = {}, ...options: string[]) => {
    const host = { ...world.host, environment: { ...world.host.environment, ...environment } };
    const exit = await run(['roles', '--repository', folder, ...options], host);
    return { exit, text: world.lines.at(-1)! };
  };
  return { ...world, folder, write, recordMain, show };
}

const verifyOnly = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

test('the main branch and the working folder are shown apart, whatever the branch is called', async (t) => {
  const project = makeProject(t, verifyOnly);
  const fresh = await project.show();
  assert.equal(fresh.exit, EXIT.passed);
  assert.match(
    fresh.text,
    /^In effect on origin\/trunk \([0-9a-f]{12}, as last fetched\):\n {2}Verify only/u,
  );
  assert.match(fresh.text, /In the working folder: the same\./u);

  project.write(example());
  const changed = await project.show();
  assert.equal(changed.exit, EXIT.passed);
  // Model and effort stand as one word right behind the role.
  assert.match(changed.text, /not in effect:[\s\S]*\n {2}review {2}gpt-6\.1-sol:xhigh {2}/u);

  const { exit, text } = await project.show({}, '--json');
  const report = JSON.parse(text) as RolesReport;
  assert.equal(exit, EXIT.passed);
  assert.equal(report.inEffect.branch, 'origin/trunk');
  assert.equal(report.inEffect.state === 'read' && report.inEffect.matrix.setup, 'verify');
  assert.equal(
    report.workingFolder.state === 'read' && report.workingFolder.matrix.setup,
    'review',
  );
  assert.equal(report.workingFolder.rolesDiffer, true);
});

test('a file Temrax does not accept stops, and a main branch Git has no record of is unknown', async (t) => {
  const project = makeProject(t, verifyOnly);
  project.recordMain('--delete');
  const before = JSON.parse((await project.show({}, '--json')).text) as RolesReport;
  assert.equal(before.inEffect.state, 'unknown');
  assert.equal(before.inEffect.branch, null);
  assert.equal(before.exit, EXIT.passed);

  project.recordMain('--auto');
  project.write({ ...verifyOnly, reviews: true });
  const refused = await project.show();
  assert.equal(refused.exit, EXIT.domainBlocked);
  assert.match(refused.text, /does not accept temrax\.config\.json\. \(invalid_document\)/u);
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
  const status = () =>
    execFileSync(gitPath(), ['-C', project.folder, 'status', '--porcelain', '--ignored'], {
      encoding: 'utf8',
    });
  for (const options of [[], ['--json']]) {
    const { text } = await project.show(
      { TEMRAX_EXAMPLE_ONE: 'invented-shell-value-never-real' },
      ...options,
    );
    assert.doesNotMatch(text, /never-real/u);
    assert.match(text, /TEMRAX_EXAMPLE_ONE/u);
  }
  const { computer } = JSON.parse(project.lines.at(-1)!) as RolesReport;
  assert.deepEqual(computer.keys, { TEMRAX_EXAMPLE_ONE: 'set', TEMRAX_EXAMPLE_TWO: 'unknown' });
  assert.equal(status(), '');
});
