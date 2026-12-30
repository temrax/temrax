// Sequences of `temrax agents apply` and `temrax agents review` on files that hold more than a first
// setup: who writes, what the project named itself, agents by hand, plans, workers and levels.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { describeAgents } from '../src/agents/matrix.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { example, makeProject, READY, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
type File = ReturnType<typeof example>;
const textOf = ({ folder }: Project) => readFileSync(join(folder, 'temrax.config.json'), 'utf8');
const fileOf = (project: Project): File => JSON.parse(textOf(project));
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
  return JSON.parse(text).refusal as string;
}
const apply = (project: Project, setup: string, ...options: string[]) =>
  written(project, 'apply', '--setup', setup, ...options);
const reviewed = (project: Project, ...options: string[]) => written(project, 'review', ...options);

const profile = (id: string, provider: string, family: string, model: string, effort = 'high') => ({
  ...{ id, provider, family, model, effort },
});
const opus = profile('who-writes', 'anthropic', 'claude', 'claude-opus-5-5');
const fable = profile('fable', 'anthropic', 'claude', 'claude-fable-5-2');
const astra = profile('worker', 'openai', 'gpt', 'gpt-6.3-astra', 'low');
const release = (provider: string, operations: string[], sides = ['base', 'candidate']) => ({
  ...{ provider, operations, sides, attachments: false },
});
const releases = (project: Project) =>
  (fileOf(project).security?.providerData ?? []).map(
    ({ provider, operations, sides }: ReturnType<typeof release>) =>
      `${provider}: ${operations.join('+')} of ${sides.join('+')}`,
  );
const ids = (project: Project) =>
  (fileOf(project).models ?? []).map(({ id }: { id: string }) => id).toSorted();
const listOf = (project: Project, role: string) =>
  fileOf(project).router.assignments.find((entry: { role: string }) => entry.role === role)
    ?.profiles;
/** A project with what \`change\` makes of the manual's file. */
function projectWith(t: TestContext, change: (file: File) => void) {
  const file = example();
  change(file);
  return makeProject(t, file);
}
const byHand = (file: File, role: string, profiles: readonly string[], policy: string) => {
  file.router.assignments.push({ role, profiles });
  file.review.familyPolicy.push({ role, policy });
};

test('a named writer stays one, whoever else has a profile of the family', async (t) => {
  const helper = { agent: 'helper', client: 'claude-code', profiles: ['fable'] };
  const client = { ...verifyOnly, schemaVersion: 10, models: [fable], agents: [helper] };
  const worker = {
    ...{ ...verifyOnly, models: [astra], work: { roles: ['work-codex'] } },
    router: { assignments: [{ role: 'work-codex', profiles: ['worker'] }] },
  };
  for (const [file, onlyFor] of [
    [client, 'claude-fable-5-2:high'],
    [worker, 'gpt-6.1-sol:high'],
  ] as const) {
    const project = makeProject(t, file);
    await apply(project, 'review', '--writers', 'claude,codex');
    // Without this family another writer has nobody.
    const only = ['--setup', 'review', '--reviewers', onlyFor];
    assert.equal(await refused(project, 'apply', ...only), 'no_eligible_profile');
    assert.match(await apply(project, 'review'), /Nothing was written/u);
    await apply(project, 'review', '--writers', 'claude');
    assert.deepEqual(
      ids(project).filter((id: string) => id.endsWith('-author')),
      ['claude-author'],
    );
    assert.match(await apply(project, 'review'), /Nothing was written/u);
  }

  // The project has named the profile of its writer itself. The next writer does not hide it.
  const own = projectWith(t, (file) => {
    file.models = [file.models[0], opus];
  });
  await reviewed(own, '--written-by', 'google', '--by', 'openai');
  assert.deepEqual(ids(own), ['claude-author', 'gemini-author', 'openai-review', 'who-writes']);
  const only = ['--setup', 'review', '--reviewers', 'claude-fable-5-2:high'];
  assert.equal(await refused(own, 'apply', ...only), 'no_eligible_profile');
});

test('a dropped writer leaves the file, unless only its profile makes the author of a list known', async (t) => {
  const project = makeProject(t, verifyOnly);
  await apply(project, 'review', '--writers', 'claude,antigravity');
  await reviewed(project, '--written-by', 'google', '--by', 'openai');
  await apply(project, 'review', '--writers', 'claude');
  // The plain name would say that Google still writes.
  assert.deepEqual(ids(project), ['claude-author', 'gemini-author-2', 'openai-review']);
  assert.match(await apply(project, 'review'), /Nothing was written/u);
  // A reviewer of the family makes the author known as well.
  const reviewers = ['--reviewers', 'gpt-6.1-sol:xhigh,gemini-4-neon:xhigh'];
  await apply(project, 'review', '--writers', 'claude', ...reviewers);
  assert.deepEqual(ids(project), ['claude-author', 'google-review', 'openai-review']);
});

test('a dropped writer does not come back because somebody still uses its profile', async (t) => {
  const users = {
    helper: (file: File) => {
      file.agents = [{ agent: 'helper', client: 'claude-code', profiles: ['claude-author'] }];
    },
    'review by hand': (file: File) => byHand(file, 'by-hand', ['claude-author'], 'any'),
    worker: (file: File) => {
      file.router.assignments.push({ role: 'work-claude', profiles: ['claude-author'] });
      file.work = { roles: ['work-claude'] };
    },
    'list for an author': (file: File) => {
      file.review.writtenBy = [{ role: 'review', family: 'gpt', profiles: ['claude-author'] }];
    },
  };
  for (const [user, change] of Object.entries(users)) {
    const project = projectWith(t, (file) => {
      file.schemaVersion = 10;
      change(file);
    });
    // While the writer stays, so does the name.
    await apply(project, 'review', '--writers', 'claude,codex');
    assert.ok(ids(project).includes('claude-author'), user);
    assert.ok(!ids(project).includes('claude-author-2'), user);

    const opusReviews = ['--reviewers', 'claude-opus-5-5:high'];
    await apply(project, 'review', '--writers', 'codex', ...opusReviews);
    const after = fileOf(project);
    const [former] = after.models.filter(({ id }: { id: string }) => id === 'claude-author-2');
    assert.deepEqual(
      [former.model, former.effort, ids(project).includes('claude-author')],
      ['claude-opus-5-6', 'high', false],
      user,
    );
    assert.match(JSON.stringify([after.agents, after.router, after.review]), /claude-author-2/u);
    assert.deepEqual(listOf(project, 'review'), ['anthropic-review'], user);
    // The table takes it for no writer either.
    const { pairings } = describeAgents(resolveConfig({ project: textOf(project) }), READY);
    const named = pairings.flatMap(({ author }) => (author.named ? [author.family] : []));
    assert.deepEqual([...new Set(named)], ['gpt'], user);
    // Claude has no reviewer now. As a writer it would stop this call.
    assert.match(await apply(project, 'review'), /Nothing was written/u, user);
    assert.match(await apply(project, 'review', ...opusReviews), /Nothing was written/u, user);

    // Named again it gets a profile of its own, and the other one stays with its user.
    await apply(
      project,
      'review',
      '--writers',
      'claude,codex',
      '--reviewers',
      'gpt-6.1-sol:xhigh,claude-opus-5-5:high',
    );
    assert.ok(
      ['claude-author', 'claude-author-2'].every((id) => ids(project).includes(id)),
      user,
    );
  }
});

test('a repeated setup keeps the profile of the reviewer, wherever one of the same model stands', async (t) => {
  for (const isFirst of [true, false]) {
    const project = projectWith(t, (file) => {
      const copy = { ...file.models[0], id: 'user-helper' };
      file.schemaVersion = 10;
      file.models = isFirst ? [copy, ...file.models] : [...file.models, copy];
      file.agents = [{ agent: 'helper', client: 'codex', profiles: ['user-helper'] }];
    });
    const before = textOf(project);
    await apply(project, 'review');
    assert.equal(textOf(project), before);
    await apply(project, 'verify');
    assert.deepEqual(ids(project), ['user-helper']);
  }
  // Two profiles of one model in the list of the reviewer: one of them stays, and nobody else is left.
  const twice = projectWith(t, (file) => {
    file.models.push({ ...file.models[0], id: 'same-again' });
    file.router.assignments[0].profiles.push('same-again');
  });
  await apply(twice, 'review');
  assert.deepEqual(
    [listOf(twice, 'review'), ids(twice)],
    [['openai-review'], ['claude-author', 'openai-review']],
  );
});

test('a list for one model makes no writer of its family', async (t) => {
  for (const writer of ['claude-author', 'who-writes']) {
    const project = projectWith(t, (file) => {
      file.models[1].id = writer;
    });
    await reviewed(project, '--written-by', 'gemini-4-carbon', '--by', 'openai');
    assert.match(await apply(project, 'review', '--reviewers', 'gpt-6.1-sol:high'), /Written/u);
    const before = textOf(project);
    // With Google as a writer this call would have nobody, or bring somebody.
    await apply(project, 'review', '--reviewers', 'gemini-4-neon:high');
    await apply(project, 'review', '--reviewers', 'gpt-6.1-sol:high');
    assert.equal(textOf(project), before, writer);
  }
});

test('the profile of a writer never becomes that of a reviewer, and stays without a review', async (t) => {
  const project = projectWith(t, (file) => {
    file.models = [file.models[0], opus];
  });
  await reviewed(project, '--written-by', 'openai', '--by', 'anthropic');
  assert.deepEqual(fileOf(project).review.writtenBy[0].profiles, ['anthropic-review']);
  assert.match(await apply(project, 'review'), /Nothing was written/u);
  // It also stays when a list for its family leaves.
  await reviewed(project, '--written-by', 'anthropic', '--by', 'openai');
  await apply(project, 'verify');
  assert.deepEqual(fileOf(project).models, [opus]);

  // The second call finds the reviewer that the first one wrote, not its twin.
  await apply(project, 'review', '--writers', 'claude,codex,antigravity');
  assert.deepEqual(listOf(project, 'review'), ['openai-review', 'anthropic-review']);
  const before = textOf(project);
  await apply(project, 'review');
  assert.equal(textOf(project), before);
});

test('a writer with reviewers of its own brings nobody into the general list', async (t) => {
  const project = makeProject(t, example());
  await reviewed(project, '--written-by', 'openai', '--by', 'google');
  await apply(project, 'review', '--writers', 'claude,codex');
  assert.deepEqual(releases(project), [
    'openai: review of base+candidate',
    'google: review of base+candidate',
  ]);
  assert.deepEqual(listOf(project, 'review'), ['openai-review']);
  // A list for one model serves no other model of the family.
  const model = makeProject(t, example());
  await reviewed(model, '--written-by', 'gpt-6.1-sol', '--by', 'google');
  await apply(model, 'review', '--writers', 'claude,codex');
  assert.deepEqual(listOf(model, 'review'), ['openai-review', 'anthropic-review']);
  // The former reviewer still makes that model known, and stays where it stood.
  const [first] = fileOf(model).models;
  await apply(model, 'review', '--reviewers', 'gemini-4-carbon:high');
  assert.equal(first.id, 'openai-review');
  assert.deepEqual(fileOf(model).models[0], first);

  await apply(project, 'verify');
  await apply(project, 'review', '--writers', 'claude,antigravity');
  await reviewed(project, '--written-by', 'google', '--by', 'anthropic');
  await apply(project, 'review', '--reviewers', 'gemini-4-neon:high');
  const taken = textOf(project);
  assert.match(await apply(project, 'review'), /Nothing was written/u);
  assert.equal(textOf(project), taken);
});

test('an agent by hand gets no release because of its name', async (t) => {
  const start = ['openai: review of base+candidate'];
  for (const [role, policy] of [
    ['qa-engineer', 'any'],
    ['second-review', 'other-family'],
  ] as const) {
    const project = projectWith(t, (file) => {
      file.models.push(fable);
      byHand(file, role, ['fable'], policy);
    });
    await apply(project, 'review', '--reviewers', 'gpt-6.1-sol:high');
    assert.deepEqual(releases(project), start, role);
    const text = await reviewed(project, '--written-by', 'anthropic', '--by', 'openai');
    assert.doesNotMatch(text, /a second time/u);
    assert.deepEqual(releases(project), start, role);
    await apply(project, 'verify');
    assert.deepEqual(releases(project), [], role);
    assert.deepEqual(listOf(project, role), ['fable']);
  }
  // A setup with plans takes the agent of that name as the one that plans, and says so.
  const planned = projectWith(t, (file) => {
    file.schemaVersion = 8;
    file.models.push(fable);
    byHand(file, 'qa-engineer', ['fable'], 'any');
  });
  assert.match(
    await apply(planned, 'review-and-qa'),
    /Check: Anthropic may receive project data: qa, base\./u,
  );
  assert.deepEqual(releases(planned), [...start, 'anthropic: qa of base']);
  assert.deepEqual(listOf(planned, 'qa-engineer'), ['fable']);
});

test('a release ends with the last job that needs it, and with no other', async (t) => {
  // The setup ends the mode in which a vendor could review its own work.
  const within = projectWith(t, (file) => {
    file.schemaVersion = 10;
    file.models.push(fable);
    file.review.familyMode = 'single-family';
    file.review.writtenBy = [
      { role: 'review', family: 'claude', profiles: ['openai-review', 'fable'] },
    ];
    file.security.providerData.push(release('anthropic', ['review']));
  });
  // Until then the release is needed.
  await reviewed(within, '--written-by', 'google', '--by', 'openai');
  assert.equal(releases(within).length, 2);
  await apply(within, 'review', '--reviewers', 'gpt-6.1-sol:xhigh');
  assert.deepEqual(releases(within), ['openai: review of base+candidate']);

  // A worker needs another release, so it keeps none for reviews.
  const worker = projectWith(t, (file) => {
    file.models.push(astra);
    file.router.assignments.push({ role: 'work-codex', profiles: ['worker'] });
    file.work = { roles: ['work-codex'] };
  });
  await apply(worker, 'review', '--reviewers', 'gemini-4-neon:high');
  assert.deepEqual(releases(worker), ['google: review of base+candidate']);

  // An agent by hand that follows no family rule can write plans, too.
  const plans = projectWith(t, (file) => {
    file.schemaVersion = 8;
    file.models.push(fable);
    byHand(file, 'by-hand', ['fable'], 'any');
    byHand(file, 'plan', ['fable'], 'any');
    file.qa = { required: [{ role: 'plan', paths: 'repository' }] };
    file.security.providerData.push(release('anthropic', ['qa'], ['base']));
  });
  await apply(plans, 'review');
  assert.deepEqual(releases(plans), ['openai: review of base+candidate', 'anthropic: qa of base']);

  // A second review may be by the vendor of the work, so its list needs the release by itself.
  const second = makeProject(t, example());
  const google = ['--written-by', 'google', '--by', 'openai', '--second', 'openai'];
  await reviewed(second, ...google);
  await reviewed(second, '--written-by', 'anthropic', '--by', 'openai', '--second', 'anthropic');
  assert.deepEqual(listOf(second, 'second-review'), ['openai-review']);
  assert.deepEqual(releases(second), [
    'openai: review of base+candidate',
    'anthropic: review of base+candidate',
  ]);
  // It leaves with the first review.
  await apply(second, 'verify');
  assert.deepEqual([fileOf(second).review, releases(second)], [undefined, []]);
});

test('a release that only gains a side is marked, and a plan that never starts is refused', async (t) => {
  const half = projectWith(t, (file) => {
    file.security.providerData = [release('openai', ['review'], ['base'])];
  });
  assert.match(
    await apply(half, 'review'),
    /Check: OpenAI may receive project data: review, base and candidate\./u,
  );

  const project = projectWith(t, (file) => {
    file.schemaVersion = 8;
    file.models.push({ ...fable, effort: 'extreme' });
    byHand(file, 'plan', ['fable'], 'any');
    file.qa = { required: [{ role: 'plan', paths: 'repository' }] };
    file.security.providerData.push(release('anthropic', ['qa'], ['base']));
  });
  const plan = ['--setup', 'review-and-qa'];
  assert.equal(await refused(project, 'apply', ...plan), 'unsupported_profile');
  await apply(project, 'review-and-qa', '--qa', 'claude-fable-5-2:high');
});

test('what a project has said about its plans, levels and payment stays', async (t) => {
  const planned = (file: File) => {
    file.schemaVersion = 10;
    file.models.push(fable, profile('more', 'anthropic', 'claude', 'claude-opus-5-6'));
    byHand(file, 'plan', ['fable', 'more'], 'other-family');
    file.qa = { required: [{ role: 'plan', paths: ['src/'] }] };
    file.security.providerData.push(release('anthropic', ['qa'], ['base']));
  };
  const project = projectWith(t, (file) => {
    planned(file);
    file.mergeGovernance.verdict.effectLevel = 'observing';
    file.credentials = {
      names: ['openai', 'anthropic'].map((provider) => ({
        provider,
        name: `TEMRAX_${provider.toUpperCase()}`,
      })),
    };
    delete file.router.route;
    file.router.maxBudgetUsd = 5;
  });
  assert.match(await apply(project, 'review-and-qa'), /Nothing was written/u);
  await apply(project, 'review-and-qa', '--reviewers', 'gpt-6.1-sol:high');
  const file = fileOf(project);
  assert.equal(file.schemaVersion, 10);
  assert.deepEqual(listOf(project, 'plan'), ['fable', 'more']);
  assert.equal(file.mergeGovernance.verdict.effectLevel, 'observing');
  assert.equal(file.router.route, undefined);
  // The plans leave with their rule.
  await apply(project, 'review');
  assert.deepEqual(fileOf(project).review.familyPolicy, [
    { role: 'review', policy: 'other-family' },
  ]);

  // A review that joins the plans takes their paths, and the plans take those of a review.
  const plans = projectWith(t, (value) => {
    planned(value);
    value.router.assignments.shift();
    value.review = { familyPolicy: value.review.familyPolicy.slice(1) };
    value.mergeGovernance = {};
  });
  await apply(plans, 'review-and-qa', '--writers', 'claude');
  const joined = fileOf(plans);
  assert.deepEqual(joined.review.required, [{ role: 'review', paths: ['src/'] }]);
  assert.deepEqual(joined.mergeGovernance, {
    gate: { effectLevel: 'required' },
    verdict: { effectLevel: 'required' },
  });
  joined.review.required[0].paths = ['lib/'];
  delete joined.qa;
  plans.write(joined);
  await apply(plans, 'review-and-qa');
  assert.deepEqual(fileOf(plans).qa.required[0].paths, ['lib/']);
});

test('another effort keeps the key of a model, and a client keeps the profile of a replaced list', async (t) => {
  const project = projectWith(t, (file) => {
    file.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OWN_KEY' }] };
    file.models[0].credentialName = 'TEMRAX_OWN_KEY';
  });
  await apply(project, 'review', '--reviewers', 'gpt-6.1-sol:high');
  const [reviewer] = listOf(project, 'review');
  assert.equal(
    fileOf(project).models.find(({ id }: { id: string }) => id === reviewer).credentialName,
    'TEMRAX_OWN_KEY',
  );

  await reviewed(project, '--written-by', 'anthropic', '--by', 'google');
  const file = fileOf(project);
  file.agents = [{ agent: 'helper', client: 'antigravity', profiles: ['google-review'] }];
  project.write(file);
  await reviewed(project, '--written-by', 'anthropic', '--by', 'openai');
  assert.ok(ids(project).includes('google-review'));

  // Over a key the command names the key of a second reviewer as well.
  Object.assign(file.router, { route: 'api-first', maxBudgetUsd: 5 });
  project.write(file);
  const both = ['--written-by', 'anthropic', '--by', 'openai', '--second', 'claude-fable-5-2:high'];
  await reviewed(project, ...both);
  const named = fileOf(project).credentials.names.map(
    ({ provider }: { provider: string }) => provider,
  );
  assert.ok(named.includes('anthropic'), named.join());
});

test('a vendor beside a named model of its own is the next one, again on the second call', async (t) => {
  const project = makeProject(t, example());
  const works = [
    ...['--written-by', 'anthropic', '--by', 'gemini-4-carbon:high,google'],
    ...['--written-by', 'openai', '--by', 'google'],
  ];
  await reviewed(project, ...works);
  const models = () =>
    fileOf(project).review.writtenBy.map(({ profiles }: { profiles: string[] }) =>
      profiles.map(
        (id) => fileOf(project).models.find((entry: { id: string }) => entry.id === id).model,
      ),
    );
  assert.deepEqual(models(), [['gemini-4-carbon', 'gemini-4-neon'], ['gemini-4-neon']]);
  const before = textOf(project);
  await reviewed(project, ...works);
  assert.equal(textOf(project), before);
  // Its own list comes first.
  await reviewed(project, '--written-by', 'openai', '--by', 'gemini-4-carbon:high');
  await reviewed(project, '--written-by', 'openai', '--by', 'google');
  assert.deepEqual(models()[1], ['gemini-4-carbon']);
});

test('both reviews by one model are said for a model with a list of its own, and again', async (t) => {
  const project = makeProject(t, verifyOnly);
  await apply(project, 'review', '--writers', 'claude,codex,antigravity');
  await reviewed(project, '--written-by', 'openai', '--by', 'google', '--second', 'anthropic');
  const sol = ['--written-by', 'gpt-6.1-sol', '--by', 'anthropic'];
  const said = /Check: Both reviews of work of gpt-6\.1-sol are by claude-opus-5-6\./u;
  assert.match(await reviewed(project, ...sol), said);
  const again = await reviewed(project, ...sol);
  assert.match(again, /Nothing was written/u);
  assert.match(again, said);
});

test('the printed commands take the file alone, and say when a review comes first', async (t) => {
  const project = makeProject(t, verifyOnly);
  const first = await apply(project, 'review', '--writers', 'claude');
  assert.match(
    first,
    /\n {2}git add temrax\.config\.json\n {2}git commit -m "Set who reviews changes" temrax\.config\.json\n/u,
  );
  assert.doesNotMatch(first, /ask for a review of this change/u);
  const inEffect = makeProject(t, example());
  assert.match(
    await apply(inEffect, 'review', '--reviewers', 'gpt-6.1-sol:high'),
    /The rules on origin\/trunk ask for a review of this change before temrax deliver merges it/u,
  );
  // Paths that leave the file out ask for none.
  const elsewhere = projectWith(t, (file) => {
    file.review.required[0].paths = ['src/'];
  });
  const text = await apply(elsewhere, 'review', '--reviewers', 'gpt-6.1-sol:high');
  assert.doesNotMatch(text, /ask for a review of this change/u);
});

test('a first setup commits the profile that nextest needs', async (t) => {
  const project = makeProject(t, verifyOnly);
  const { folder } = project;
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      ['-C', folder, '-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', ...args],
      { stdio: 'pipe' },
    );
  mkdirSync(join(folder, '.config'));
  writeFileSync(join(folder, '.config/nextest.toml'), '[profile.ci.junit]\npath = "junit.xml"\n');
  const command = { name: 'rust', cwd: '.', tool: 'cargo', format: 'junit' };
  const commands = [
    { ...command, args: ['nextest', 'run', '--profile', 'temrax'], reports: [{ files: 'r.xml' }] },
  ];
  const file = JSON.parse(textOf(project));
  file.schemaVersion = 10;
  file.evidence.stack = { adapter: 'commands', commands };
  git('rm', '--quiet', '--cached', 'temrax.config.json');
  git('commit', '--quiet', '--message', 'without');
  project.write(file);
  assert.match(
    await apply(project, 'review', '--writers', 'claude'),
    /\n {2}git add temrax\.config\.json .*\.config\/nextest\.toml\n/u,
  );
});

test('a model that only the project knows can review and write', async (t) => {
  const house = profile('house', 'openai', 'gpt', 'house-model');
  const project = projectWith(t, (file) => {
    file.models.push(house);
  });
  await apply(project, 'review', '--reviewers', 'house-model:high');
  assert.deepEqual(listOf(project, 'review'), ['house']);
  await reviewed(project, '--written-by', 'house-model', '--by', 'anthropic');
  assert.deepEqual(fileOf(project).review.writtenBy, [
    { role: 'review', model: 'house-model', profiles: ['anthropic-review'] },
  ]);
});

test('a refusal says where the reviewers of an author stand, and what a lone agent waits for', async (t) => {
  const project = makeProject(t, example());
  await reviewed(project, '--written-by', 'openai', '--by', 'google');
  const own = fileOf(project);
  own.review.writtenBy[0].profiles = ['openai-review'];
  project.write(own);
  const setup = ['--setup', 'review', '--writers', 'claude,codex'];
  const answer = JSON.parse((await call(project, 'apply', ...setup)).text);
  assert.equal(answer.refusal, 'no_eligible_profile');
  assert.match(answer.message, /change them with temrax agents review/u);

  project.write(example());
  const waiting = fileOf(project);
  waiting.review.familyPolicy[0].policy = 'other-model';
  project.write(waiting);
  const before = describeAgents(resolveConfig({ project: textOf(project) }), READY);
  const prior = (provider: string) =>
    before.pairings.find(({ author }) => author.provider === provider)?.code;
  assert.equal(prior('anthropic'), 'first_review_missing');
  const changed = await reviewed(project, '--written-by', 'anthropic', '--by', 'google');
  assert.match(changed, /Anthropic\s+nobody \(first_review_missing\)/u);
  assert.deepEqual(fileOf(project).review.writtenBy[0].profiles, ['google-review']);

  project.write(waiting);
  const original = textOf(project);
  assert.equal(prior('google'), 'author_unknown');
  const result = await call(project, 'review', '--written-by', 'google', '--by', 'anthropic');
  assert.equal(result.exit, EXIT.refused, result.text);
  assert.equal(textOf(project), original);
  const { refusal, message } = JSON.parse(result.text);
  assert.equal(refusal, 'first_review_missing');
  assert.match(message, /reviews only after a first review, and none can run/u);
});

test('a reviewer that made an author known stays for that, and tags end the notice on them', async (t) => {
  const project = makeProject(t, example());
  await reviewed(project, '--written-by', 'anthropic', '--by', 'google');
  await reviewed(project, '--written-by', 'gemini-4-neon', '--by', 'openai');
  const text = await reviewed(project, '--written-by', 'anthropic', '--by', 'openai');
  assert.ok(ids(project).includes('google-review'), text);

  const file = fileOf(project);
  file.review.second = { role: 'second-review', tags: ['security'] };
  project.write(file);
  const second = ['--written-by', 'anthropic', '--by', 'openai', '--second', 'google'];
  assert.doesNotMatch(await reviewed(project, ...second), /Nothing asks for a second review/u);
});

test('an empty section stays, and the least indentation is the unit of the file', async (t) => {
  const project = makeProject(t, verifyOnly);
  const text = [
    '{ "operation": {',
    '      "mode": "single-user"',
    '  },',
    '  "schemaVersion": 7,',
    '  "execution": {}',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(project.folder, 'temrax.config.json'), text);
  await apply(project, 'review', '--writers', 'claude');
  assert.match(textOf(project), /\n {2}"execution": \{\},?\n/u);
  assert.match(textOf(project), /\n {2}"router": \{\n {4}"/u);
  await apply(project, 'verify');
  assert.deepEqual(fileOf(project).execution, {});
});

test('a change that comes in between leaves no file of the command behind', async (t) => {
  const project = makeProject(t, example());
  const names = readdirSync(project.folder);
  const lines: string[] = [];
  const racing = {
    ...project.host,
    write: (line: string) => void lines.push(line),
    get home() {
      project.write(verifyOnly);
      return project.host.home;
    },
  };
  const options = ['agents', 'apply', '--repository', project.folder, '--setup', 'verify'];
  assert.equal(await run(options, racing), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'config_changed');
  assert.deepEqual(readdirSync(project.folder), names);
});

test('the setups end in files that say the same as their table', async (t) => {
  const project = makeProject(t, verifyOnly);
  for (const [setup, ...options] of [
    ['review', '--writers', 'claude,codex'],
    ['review-and-qa'],
    ['review', '--pay', 'api'],
    ['review', '--writers', 'antigravity'],
  ] as [string, ...string[]][]) {
    await apply(project, setup, ...options);
    const config = resolveConfig({ project: textOf(project) });
    const { hints } = describeAgents(config, READY);
    assert.ok(!hints.some(({ level }) => level === 'blocking'), setup);
    assert.match(await apply(project, setup), /Nothing was written/u);
  }
});

test('of two profiles with one model each list keeps the one it has', async (t) => {
  const project = projectWith(t, (file) => {
    file.schemaVersion = 10;
    const [sol] = file.models;
    file.models = [{ ...sol, id: 'for-google' }, sol, ...file.models.slice(1)];
    file.models.push(profile('neon', 'google', 'gemini', 'gemini-4-neon'));
    file.review.writtenBy = [{ role: 'review', family: 'gemini', profiles: ['for-google'] }];
  });
  const lists = () => [listOf(project, 'review'), fileOf(project).review.writtenBy[0].profiles];
  const before = lists();
  await apply(project, 'review');
  assert.deepEqual(lists(), before);
  await reviewed(project, '--written-by', 'google', '--by', 'gpt-6.1-sol:xhigh');
  assert.deepEqual(lists(), before);
  assert.ok(ids(project).includes('for-google') && ids(project).includes('openai-review'));
  // Of two of them in one list the first one stays, wherever it stands in `models`.
  const double = projectWith(t, (file) => {
    file.models = [{ ...file.models[0], id: 'spare' }, ...file.models];
    file.router.assignments[0].profiles = ['openai-review', 'spare'];
  });
  await apply(double, 'review');
  assert.deepEqual(listOf(double, 'review'), ['openai-review']);
});

test('a named reviewer that never starts is refused, also behind one that does', async (t) => {
  const project = makeProject(t, verifyOnly);
  for (const [bad, code, ...more] of [
    ['gemini-not-real:high', 'unsupported_profile'],
    ['gpt-example:high', 'budget_exceeded', '--pay', 'api'],
  ] as const) {
    const names = ['--writers', 'claude', '--reviewers', `gpt-6.1-sol:xhigh,${bad}`, ...more];
    assert.equal(await refused(project, 'apply', '--setup', 'review', ...names), code);
  }
  // One of the file that this call makes useless, and one of an agent that it has no part in.
  const elsewhere = { ...fable, endpoint: 'https://models.example.invalid/v1' };
  const switched = projectWith(t, (file) => {
    file.models.push(elsewhere);
    file.router.assignments[0].profiles.push('fable');
  });
  const byKey = ['--setup', 'review', '--pay', 'api'];
  assert.equal(await refused(switched, 'apply', ...byKey), 'endpoint_mismatch');
  const beside = projectWith(t, (file) => {
    file.models.push({
      ...elsewhere,
      ...file.models[0],
      id: 'other',
      endpoint: elsewhere.endpoint,
    });
    file.router.assignments.push({ role: 'audit', profiles: ['other'] });
    file.review.familyPolicy.push({ role: 'audit', policy: 'any' });
  });
  await apply(beside, 'review', '--pay', 'api', '--reviewers', 'gpt-6.1-sol:xhigh');
  // An agent by hand with the usual name of a job that nobody asks for.
  for (const role of ['qa-engineer', 'second-review']) {
    const byHand = projectWith(t, (file) => {
      file.models.push({ ...fable, id: 'by-hand' });
      file.router.assignments.push({ role, profiles: ['by-hand'] });
      file.review.familyPolicy.push({ role, policy: 'any' });
    });
    await apply(byHand, 'review', '--pay', 'api');
  }
  // The list for another author has the same model at another address, and had it before.
  const other = projectWith(t, (file) => {
    file.schemaVersion = 10;
    file.router.route = 'api-first';
    file.router.maxBudgetUsd = 10;
    file.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }] };
    file.models.push({ ...file.models[0], id: 'far', endpoint: elsewhere.endpoint });
    file.models.push(profile('neon', 'google', 'gemini', 'gemini-4-neon'));
    file.review.writtenBy = [{ role: 'review', family: 'gemini', profiles: ['far'] }];
  });
  await reviewed(other, '--written-by', 'anthropic', '--by', 'openai');
  const twin = 'gpt-6.1-sol:xhigh,gemini-4-neon:high';
  await apply(project, 'review', '--writers', 'claude', '--reviewers', twin);
  const by = ['--written-by', 'anthropic', '--by', 'gpt-6.1-sol:xhigh,gemini-not-real:high'];
  assert.equal(await refused(project, 'review', ...by), 'unsupported_profile');
});

test('what the file asks for counts without an agent, and what no setup covers is refused', async (t) => {
  // The paths of a review that nobody does yet.
  const waiting = makeProject(t, {
    ...verifyOnly,
    review: { required: [{ role: 'review', paths: ['lib/', 'src/a/'] }] },
  });
  assert.match(
    await apply(waiting, 'review', '--writers', 'claude', '--scope', 'src/'),
    /\n {2}Check: Review turns off for lib\/\.\n/u,
  );
  // A file with the name of the setting for the whole project.
  const named = makeProject(t, {
    ...verifyOnly,
    review: { required: [{ role: 'review', paths: ['lib/', 'repository'] }] },
  });
  writeFileSync(join(named.folder, 'repository'), '');
  const both = ['--setup', 'review', '--writers', 'claude', '--scope', 'repository,src/'];
  assert.equal(await refused(named, 'apply', ...both), 'invalid_option');
  assert.match(
    await apply(named, 'review', '--writers', 'claude', '--scope', './repository,src/'),
    /\n {2}Check: Review turns off for lib\/\.\n/u,
  );
  // One agent cannot do both jobs, and only a model of Anthropic plans.
  const same = projectWith(t, (file) => {
    file.router.assignments[0].role = 'qa-engineer';
    file.review.familyPolicy = [{ role: 'qa-engineer', policy: 'other-family' }];
    file.review.required = [{ role: 'qa-engineer', paths: 'repository' }];
  });
  assert.equal(await refused(same, 'apply', '--setup', 'review-and-qa'), 'agents_unsupported');
  await apply(same, 'review', '--reviewers', 'gpt-6.1-sol:high');
  const planners = projectWith(t, (file) => {
    file.schemaVersion = 10;
    file.models.push(fable, profile('neon', 'google', 'gemini', 'gemini-4-neon'));
    file.router.assignments.push(
      { role: 'plan', profiles: ['fable'] },
      { role: 'plan-too', profiles: ['neon'] },
    );
    file.qa = { required: ['plan', 'plan-too'].map((role) => ({ role, paths: 'repository' })) };
  });
  await reviewed(planners, '--written-by', 'anthropic', '--by', 'openai');
  assert.ok(
    !releases(planners).some((line: string) => line.startsWith('google')),
    releases(planners).join(),
  );
  const oneFamily = projectWith(t, (file) => {
    file.review.familyMode = 'single-family';
  });
  assert.equal(await refused(oneFamily, 'apply', '--setup', 'verify'), 'agents_unsupported');
  // Without a review there is nothing to end.
  await apply(makeProject(t, { ...verifyOnly, review: { familyMode: 'single-family' } }), 'verify');
  const router = { budgetPolicy: 'warn', maxBudgetUsd: 0 };
  const spent = makeProject(t, { ...verifyOnly, schemaVersion: 9, router });
  const byKey = ['--setup', 'review', '--writers', 'claude', '--pay', 'api'];
  assert.equal(await refused(spent, 'apply', ...byKey), 'budget_exceeded');
  await apply(spent, 'review', '--writers', 'claude');
  // The name of the second review is taken by the first one.
  const taken = projectWith(t, (file) => {
    file.schemaVersion = 10;
    file.router.assignments[0].role = 'second-review';
    file.review.familyPolicy = [{ role: 'second-review', policy: 'other-family' }];
    file.review.required = [{ role: 'second-review', paths: 'repository' }];
  });
  const by = ['--written-by', 'anthropic', '--by', 'google'];
  assert.equal(await refused(taken, 'review', ...by, '--second', 'openai'), 'agents_unsupported');
  await reviewed(taken, ...by);
});
