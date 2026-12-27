// What `temrax agents apply` must not do on the way: release what a project withholds, take a helper
// for a writer, end a review by hand, lay a file out anew, or print a command that cannot run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { describeAgents } from '../src/agents/matrix.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { example, makeProject, READY, runPrinted, verifyOnly } from './support/agents-world.ts';
import { wordsInShells } from './support/shells.ts';
import { gitPath } from './support/world.ts';

type Project = ReturnType<typeof makeProject>;
const place = ({ folder }: Project) => join(folder, 'temrax.config.json');
const textOf = (project: Project) => readFileSync(place(project), 'utf8');
const fileOf = (project: Project) => JSON.parse(textOf(project));
const call = (project: Project, ...options: string[]) =>
  project.run('agents', 'apply', '--repository', project.folder, ...options);
async function apply(project: Project, ...options: string[]) {
  const { exit, text } = await call(project, ...options);
  assert.equal(exit, EXIT.passed, text);
  return text;
}
/** The refusal of a call that must leave the file as it is. */
async function refused(project: Project, ...options: string[]) {
  const before = textOf(project);
  const { exit, text } = await call(project, ...options);
  assert.equal(exit, EXIT.refused, text);
  assert.equal(textOf(project), before);
  return JSON.parse(text) as { refusal: string; message: string };
}
const review = ['--setup', 'review'];

test('what a project withholds from a provider is withheld from the next one, and its end is marked', async (t) => {
  const file = example();
  file.security.providerData[0].exclude = ['secrets/**'];
  const project = makeProject(t, file);
  const moved = await apply(project, ...review, '--reviewers', 'gemini-4-neon:high');
  const [release, ...others] = fileOf(project).security.providerData;
  assert.deepEqual([release.provider, release.exclude, others], ['google', ['secrets/**'], []]);
  assert.match(moved, /Check: Google may receive .* base and candidate, without secrets\/\*\*\./u);
  assert.match(moved, /\n {2}OpenAI no longer receives project data\.\n/u);

  const off = await apply(project, '--setup', 'verify');
  assert.match(
    off,
    /Check: Google no longer receives project data\. .*: secrets\/\*\*\. Put that/u,
  );
});

test('a new release takes every pattern along that the project withholds from anybody', async (t) => {
  const file = example();
  const [openai] = file.security.providerData;
  file.security.providerData = [
    { ...openai, exclude: ['secrets/**'] },
    { ...openai, provider: 'anthropic', exclude: ['customers/**', 'secrets/**'] },
  ];
  // An agent by hand keeps the second one.
  file.models.push(second);
  file.router.assignments.push({ role: 'by-hand', profiles: ['claude-second'] });
  file.review.familyPolicy.push({ role: 'by-hand', policy: 'any' });
  const project = makeProject(t, file);
  await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:xhigh,gemini-4-neon:high');
  const { providerData } = fileOf(project).security;
  const google = providerData.find(({ provider }: { provider: string }) => provider === 'google');
  assert.deepEqual(google.exclude.toSorted(), ['customers/**', 'secrets/**']);
  // One release ends while another one still withholds the same.
  const text = await apply(project, ...review, '--reviewers', 'gemini-4-neon:high');
  assert.match(text, /\n {2}OpenAI no longer receives project data\.\n/u);
  assert.doesNotMatch(text, /What was withheld/u);
});

test('a helper in a client is no writer, so a repeated setup brings no new provider', async (t) => {
  const helper = { agent: 'helper', client: 'codex', profiles: ['openai-small'] };
  const small = { id: 'openai-small', provider: 'openai', family: 'gpt', model: 'gpt-6.3-astra' };
  const file = { ...example(), schemaVersion: 10, agents: [helper] };
  file.models.push({ ...small, effort: 'low' });
  const project = makeProject(t, file);
  assert.match(await apply(project, ...review), /Nothing was written/u);
  // The same where the project itself has named the profile of its writer.
  project.write(JSON.parse(JSON.stringify(file).replaceAll('claude-author', 'who-writes')));
  assert.match(await apply(project, ...review), /Nothing was written/u);
  // A writer that is named does bring one.
  const text = await apply(project, ...review, '--writers', 'claude,codex');
  assert.match(text, /Check: Anthropic may receive project data/u);
});

for (const policyByHand of ['other-family', 'other-model', 'any'])
  test(`review turns off beside a review by hand (${policyByHand}), which keeps its writers, and takes the second along`, async (t) => {
    const file = example();
    for (const [role, policy] of [
      ['by-hand', policyByHand],
      ['second-review', 'other-model'],
    ] as const) {
      file.router.assignments.push({ role, profiles: ['openai-review'] });
      file.review.familyPolicy.push({ role, policy });
    }
    const project = makeProject(t, file);
    await apply(project, '--setup', 'verify');
    const { router, review: left, models, security } = fileOf(project);
    assert.deepEqual(router.assignments, [{ role: 'by-hand', profiles: ['openai-review'] }]);
    assert.deepEqual(left, {
      familyPolicy: [{ role: 'by-hand', policy: policyByHand }],
      rounds: 4,
    });
    assert.deepEqual(models.map(({ id }: { id: string }) => id).sort(), [
      'claude-author',
      'openai-review',
    ]);
    // The review by hand still sends the change.
    assert.deepEqual(security.providerData, example().security.providerData);
  });

test('a setup ends the review within one family only when the reviewers are named', async (t) => {
  const file = example();
  file.review.familyMode = 'single-family';
  file.models[0] = {
    ...file.models[0],
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-fable-5-2',
    effort: 'high',
  };
  file.security.providerData[0].provider = 'anthropic';
  const project = makeProject(t, file);
  const { refusal, message } = await refused(project, ...review);
  assert.equal(refusal, 'agents_unsupported');
  assert.match(message, /review\.familyMode/u);
  await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:xhigh');
  assert.equal(fileOf(project).review.familyMode, 'cross-family');
});

test('a gate that only observes is named', () => {
  const codes = (file: object) =>
    describeAgents(resolveConfig({ project: JSON.stringify(file) }), READY).hints.map(
      ({ code }) => code,
    );
  const file = example();
  assert.ok(!codes(file).includes('delivery_mode'));
  assert.ok(
    codes({ ...file, mergeGovernance: { gate: { effectLevel: 'observing' } } }).includes(
      'delivery_mode',
    ),
  );
  assert.ok(
    codes({ ...file, evidence: { verify: { effectLevel: 'observing' } } }).includes(
      'delivery_mode',
    ),
  );
});

test('every layout of a file stays as its author wrote it', async (t) => {
  const project = makeProject(t, example());
  const one = JSON.stringify(example(), null, 2);
  const spaced = '{ "role": "own",   "profiles": ["openai-review"] }';
  // In a section that the setup has no part in.
  const slots = '"execution": { "slots": { "load": 3,   "lanes": 1 } }';
  const withSlots = (text: string) =>
    text.replace(/^\{(\n\s+|\s)/u, (_, space) => `{${space}${slots},${space}`);
  const oneLine = one.replace(
    /"assignments": \[[\s\S]*?\n {4}\]/u,
    `"assignments": [{ "role": "review", "profiles": ["openai-review"] }, ${spaced}]`,
  );
  for (const [what, text] of [
    ['the first member beside the brace', one.replace(/^\{\n {2}/u, '{ ')],
    ['a blank line behind the brace', one.replace('{\n', '{\n\n')],
    ['no line end at the end', one],
    ['four spaces', JSON.stringify(example(), null, 4) + '\n'],
    ['no blanks before a line', one.replaceAll(/^ +/gmu, '')],
    ['a list on one line', oneLine],
  ] as const) {
    assert.notEqual(text, one + '\n', what);
    writeFileSync(place(project), withSlots(text));
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high,claude-opus-5-5:high');
    const written = textOf(project);
    assert.ok(written.includes(slots), what);
    // The same setup again has nothing to change.
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high,claude-opus-5-5:high');
    assert.equal(textOf(project), written, what);
    writeFileSync(place(project), text);
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high,claude-opus-5-5:high');
    const lines = new Set(textOf(project).split('\n'));
    // Only the line of the list and the effort of the first reviewer differ.
    const gone = text.split('\n').filter((line) => !lines.has(line));
    assert.deepEqual(
      gone.map((line) => line.trim()),
      what === 'a list on one line'
        ? [`"assignments": [{ "role": "review", "profiles": ["openai-review"] }, ${spaced}]`]
        : ['"openai-review"', '"effort": "xhigh"'],
      what,
    );
    if (what === 'a list on one line')
      assert.ok(
        textOf(project).includes(`["openai-review-2", "anthropic-review"] }, ${spaced}]`),
        textOf(project),
      );
    assert.equal(textOf(project).endsWith('\n'), text.endsWith('\n'), what);
    if (what === 'four spaces')
      assert.equal(textOf(project), JSON.stringify(fileOf(project), null, 4) + '\n');
  }
  // A file on one single line is laid out anew.
  writeFileSync(place(project), JSON.stringify(verifyOnly));
  await apply(project, ...review, '--writers', 'claude');
  resolveConfig({ project: textOf(project) });
  assert.equal(textOf(project).trimEnd(), JSON.stringify(fileOf(project), null, 2));
});

test('the lines of a section that a setup has no part in keep their bytes in every layout', async (t) => {
  const project = makeProject(t, verifyOnly);
  for (const [what, tab, eol, end] of [
    ['LF and two blanks', '  ', '\n', '\n'],
    ['CRLF', '  ', '\r\n', '\r\n'],
    ['tabs', '\t', '\n', '\n'],
    ['four blanks', '    ', '\n', '\n'],
    ['no line end at the end', '  ', '\n', ''],
  ] as const) {
    const worker = { id: 'worker', provider: 'openai', family: 'gpt', model: 'gpt-6.3-astra' };
    const own = [
      `${tab}"execution": {`,
      `${tab}${tab}"slots": { "load": 3,   "lanes": 1 }`,
      `${tab}},`,
      `${tab}"work": { "roles": ["work-codex", "work-codex-xhigh"] },`,
      `${tab}"operation": {"mode":"single-user"},`,
    ].map((line) => line + eol);
    const text = [
      `{${eol}${tab}"schemaVersion": 7,${eol}`,
      ...own,
      `${tab}"models": [${JSON.stringify({ ...worker, effort: 'high' })}],${eol}`,
      `${tab}"router": {${eol}${tab}${tab}"assignments": [${eol}`,
      ...['work-codex', 'work-codex-xhigh'].map(
        (role, index) =>
          `${tab.repeat(3)}{ "role": "${role}", "profiles": ["worker"] }${index ? '' : ','}${eol}`,
      ),
      `${tab}${tab}]${eol}${tab}}${eol}}${end}`,
    ].join('');
    writeFileSync(place(project), text);
    await apply(project, ...review, '--writers', 'claude');
    assert.ok(textOf(project).includes(own.join('')), `${what}: ${textOf(project)}`);
    assert.equal(textOf(project).endsWith('}' + end), true, what);
    const written = textOf(project);
    await apply(project, ...review, '--writers', 'claude');
    assert.equal(textOf(project), written, what);
  }
});

test('a file that changes while the command works keeps the change', async (t) => {
  const project = makeProject(t, example());
  const { host, folder } = project;
  const other = {
    ...example(),
    pricing: undefined,
    operation: { mode: 'single-user' },
    evidence: {},
  };
  const lines: string[] = [];
  const racing = {
    ...host,
    write: (line: string) => void lines.push(line),
    get home() {
      project.write(other);
      return host.home;
    },
  };
  const options = ['agents', 'apply', '--repository', folder, '--setup', 'verify'];
  assert.equal(await run(options, racing), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'config_changed');
  assert.equal(textOf(project), JSON.stringify(other, null, 2) + '\n');
});

test('the number that temrax agents shows is the one --expect takes', async (t) => {
  const project = makeProject(t, example());
  const [, shown] = /In the working folder \(([0-9a-f]{12})\): the same\./u.exec(
    (await project.show()).text,
  )!;
  const { workingFolder } = JSON.parse((await project.show({}, '--json')).text);
  assert.equal(workingFolder.fingerprint, shown);
  await apply(project, '--setup', 'verify', '--expect', shown!);
  // Other line ends are the same file for Git, and one more blank makes another one.
  project.write(example());
  writeFileSync(place(project), textOf(project).replaceAll('\n', '\r\n'));
  await apply(project, '--setup', 'verify', '--expect', shown!);
  project.write(example());
  writeFileSync(place(project), textOf(project) + ' ');
  assert.equal(
    (await refused(project, '--setup', 'verify', '--expect', shown!)).refusal,
    'config_changed',
  );
  const { refusal } = await refused(project, ...review, '--writers', 'claude', '--expect', shown!);
  assert.equal(refusal, 'config_changed');
});

test('the same model at another effort keeps its endpoint, and an agent in two places says which one', async (t) => {
  const file = { ...example(), schemaVersion: 10, agents: [] as object[] };
  file.models[0].endpoint = 'https://models.example.invalid/v1';
  const project = makeProject(t, file);
  await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high');
  const [profile] = fileOf(project).models.filter(
    ({ provider }: { provider: string }) => provider === 'openai',
  );
  assert.deepEqual(
    [profile.effort, profile.endpoint],
    ['high', 'https://models.example.invalid/v1'],
  );

  project.write({
    ...verifyOnly,
    schemaVersion: 10,
    agents: [{ agent: 'review', client: 'codex', callerModel: true }],
  });
  const { refusal, message } = await refused(project, ...review, '--writers', 'claude');
  assert.equal(refusal, 'agent_routed');
  assert.match(message, /agent review itself, .* names it for codex already/u);
});

test('a budget that only warns is not called a limit', async (t) => {
  const file = { ...verifyOnly, schemaVersion: 9, router: { budgetPolicy: 'warn' } };
  const project = makeProject(t, file);
  const text = await apply(project, ...review, '--writers', 'claude', '--pay', 'api');
  assert.match(text, /costs more than 10 USD is reported and goes on/u);
  assert.doesNotMatch(text, /may cost up to/u);
});

test('the printed commands run where Git ignores a folder, follows a link or has the branch', async (t) => {
  const project = makeProject(t, verifyOnly);
  const { folder } = project;
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      ['-C', folder, '-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', ...args],
      { encoding: 'utf8', stdio: 'pipe' },
    );
  /** Runs the printed commands, and gives the files of init and those in the commit. */
  const setUp = async (between = () => {}) => {
    const { exit, text } = await project.run('init', '--repository', folder);
    assert.equal(exit, EXIT.passed, text);
    between();
    const answer = await apply(project, ...review, '--writers', 'claude');
    const [, add, commit] = /\n {2}(git add .*)\n {2}(git commit -m "Set up Temrax" .*)\n/u.exec(
      answer,
    )!;
    runPrinted(folder, add!);
    runPrinted(folder, commit!, 'cmd');
    const inCommit = git('show', '--name-only', '--format=', 'HEAD').trim().split('\n');
    const { changed } = JSON.parse(text) as { changed: string[] };
    return { answer, changed: changed.toSorted(), inCommit: inCommit.toSorted() };
  };
  const start = () => {
    git('config', 'user.name', 'Example');
    git('config', 'user.email', 'e@example.invalid');
    rmSync(place(project));
    writeFileSync(join(folder, 'package.json'), '{}');
    git('add', '--all');
    git('commit', '--quiet', '--message', 'without');
  };
  start();
  const without = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(folder, '.gitignore'), '.claude/\n');
  const ignoring = await setUp();
  assert.match(
    ignoring.answer,
    /Git ignores \.claude\/settings\.json, \.claude\/skills\/temrax-spec\/SKILL\.md, .*, so/u,
  );
  assert.deepEqual(
    ignoring.inCommit,
    ignoring.changed.filter((path) => !path.startsWith('.claude/')),
  );
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '?? .gitignore\n');

  git('reset', '--quiet', '--hard', without);
  git('clean', '--quiet', '-dfx');
  mkdirSync(join(folder, 'shared/our skills/temrax-team'), { recursive: true });
  writeFileSync(join(folder, 'shared/our skills/temrax-team/SKILL.md'), 'Of the project.\n');
  mkdirSync(join(folder, '.claude'));
  symlinkSync(join(folder, 'shared/our skills'), join(folder, '.claude/skills'), 'junction');
  mkdirSync(join(folder, 'shared/agents'));
  mkdirSync(join(folder, '.agents'));
  symlinkSync(join(folder, 'shared/agents'), join(folder, '.agents/skills'), 'junction');
  const linked = await setUp();
  // Without the quotes a shell would take the name apart.
  assert.match(linked.answer, /git add .*"shared\/our skills\/temrax-ship\/SKILL\.md"/u);
  assert.deepEqual(linked.inCommit, linked.changed);
  for (const skills of ['shared/our skills', 'shared/agents'])
    assert.ok(
      linked.inCommit.includes(`${skills}/temrax-ship/SKILL.md`),
      linked.inCommit.join(' '),
    );

  // cmd takes single quotes for letters, so the words stand in double ones.
  const linkSkills = (target: string) => {
    git('reset', '--quiet', '--hard', without);
    git('clean', '--quiet', '-dfx');
    mkdirSync(join(folder, target), { recursive: true });
    mkdirSync(join(folder, '.claude'));
    symlinkSync(join(folder, target), join(folder, '.claude/skills'), 'junction');
  };
  // A folder with a name that the command uses for itself.
  linkSkills('edited');
  const plain = await setUp();
  assert.deepEqual(plain.inCommit, plain.changed);
  assert.doesNotMatch(plain.answer, /not from temrax init is/u);
  linkSkills("it's ours (R&D)");
  const named = await setUp();
  assert.deepEqual(named.inCommit, named.changed);
  const [, adding, committing] = /\n {2}git (add .*)\n {2}git (commit .*)\n/u.exec(named.answer)!;
  for (const [line, start] of [
    [adding, ['add']],
    [committing, ['commit', '-m', 'Set up Temrax']],
  ] as const)
    for (const [shell, words] of wordsInShells(t, line!)) {
      assert.deepEqual(words.slice(0, start.length), start, shell);
      assert.deepEqual(words.slice(start.length).toSorted(), named.changed, shell);
    }
  assert.ok(named.inCommit.includes("it's ours (R&D)/temrax-spec/SKILL.md"), named.inCommit.join());
  // A shell would run a part of this one, so no command holds it.
  linkSkills('of $(git tag HIT) and `git tag HIT`');
  const odd = await setUp();
  assert.match(
    odd.answer,
    /Check: A shell or Git could read .*: of \$\(git tag HIT\) and `git tag HIT`\/temrax-spec\/SKILL\.md, /u,
  );
  assert.doesNotMatch(odd.answer, /git (?:add|commit) [^\n]*HIT/u);
  assert.deepEqual(
    odd.inCommit,
    odd.changed.filter((path) => !path.startsWith('of $(')),
  );
  assert.equal(git('tag'), '');

  // Init adds lines for folders that a tool hides itself. They go along, and what somebody else wrote there does not.
  for (const [before, after, there = '', gone = ''] of [
    [undefined, undefined],
    ['dist/', undefined],
    ['dist/\r\n', undefined],
    ['dist/\n', 'mine/\n'],
    // Each of these looks like a line of setup, and setup adds none of them here.
    ['dist/\n', 'mine/_/\n'],
    ['dist/\n', '.venv/\n'],
    ['dist/\n', '\n'],
    ['dist/\n', '.ruff_cache/\n'],
    // A cache that no file of the project tells of lies there already.
    ['dist/\n', undefined, '.mypy_cache/\n'],
    // Somebody took a line out, or wrote another one in its place.
    ['dist/\nmine/\n', '', '', 'mine/\n'],
    ['dist/\n', '', '', 'dist/\n'],
    ['dist/\n', '', '', 'st/'],
    // A second name for the same file changes nothing in it.
    ['dist/\n', undefined, '', 'two names'],
  ]) {
    git('reset', '--quiet', '--hard', without);
    git('clean', '--quiet', '-dfx');
    const manifest = { scripts: { prepare: 'husky .tools/husky' } };
    writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(folder, 'ruff.toml'), '');
    writeFileSync(join(folder, 'go.mod'), 'module example.org/x\n');
    writeFileSync(join(folder, 'x_test.go'), 'package x\n\nfunc TestX(t *testing.T) {}\n');
    mkdirSync(join(folder, '.tools/husky'), { recursive: true });
    writeFileSync(join(folder, '.tools/husky/pre-commit'), '');
    if (before !== undefined) writeFileSync(join(folder, '.gitignore'), before);
    git('add', '--all');
    git('commit', '--quiet', '--message', 'with tools');
    if (there) mkdirSync(join(folder, there.trim()));
    if (there) writeFileSync(join(folder, there.trim(), '.gitignore'), '*\n');
    const lines = `${there}.ruff_cache/\n.tools/husky/_/\n`;
    const tools = await setUp(() => {
      const file = join(folder, '.gitignore');
      if (after !== undefined) appendFileSync(file, after);
      if (gone === 'two names') linkSync(file, join(project.root, 'other-name'));
      else if (gone) writeFileSync(file, readFileSync(file, 'utf8').replace(gone, ''));
    });
    assert.ok(tools.changed.includes('.gitignore'));
    const own = after === undefined ? [] : ['.gitignore'];
    const isNamed = /Check: A change that is not from temrax init is in \.gitignore, so/u;
    assert.equal(isNamed.test(tools.answer), own.length > 0);
    assert.deepEqual(
      tools.inCommit,
      tools.changed.filter((path) => !own.includes(path)),
    );
    assert.equal(
      git('status', '--porcelain', '--untracked-files=all'),
      own.map((path) => ` M ${path}\n`).join(''),
    );
    const rules = readFileSync(join(folder, '.gitignore'), 'utf8').replaceAll('\r', '');
    assert.ok(rules.endsWith(`${lines}${after ?? ''}`), rules);
  }
  linkSkills('shared/last');
  await setUp();

  // The next setup finds the branch of the last one.
  assert.match(
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high'),
    /git switch -c temrax-agents\n/u,
  );
  git('branch', 'temrax-agents');
  const again = await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:xhigh');
  assert.match(
    again,
    /git switch -c temrax-agents-2\n[\s\S]*git push -u origin temrax-agents-2\n/u,
  );
  // Somebody else has pushed one of this name.
  git('push', '--quiet', 'origin', 'HEAD:refs/heads/temrax-agents-2');
  git('fetch', '--quiet');
  assert.match(
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high'),
    /git switch -c temrax-agents-3\n/u,
  );
});

const second = {
  ...{ id: 'claude-second', provider: 'anthropic', family: 'claude' },
  ...{ model: 'claude-fable-5-2', effort: 'high' },
};

test('the printed commit holds what setup wrote, and names every other change in a file of setup', async (t) => {
  const project = makeProject(t, verifyOnly);
  const { folder } = project;
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', folder, ...args], { encoding: 'utf8', stdio: 'pipe' });
  git('config', 'user.name', 'Example');
  git('config', 'user.email', 'e@example.invalid');
  git('config', 'core.autocrlf', 'false');
  rmSync(place(project));
  const at = (path: string) => join(folder, path);
  const read = (path: string) => readFileSync(at(path), 'utf8');
  mkdirSync(at('.claude'));
  for (const [path, text] of [
    ['AGENTS.md', '# Rules\n'],
    ['CLAUDE.md', '# Mine\n'],
    ['GEMINI.md', '# Mine too\n'],
    ['.claude/settings.json', '{ "model": "opus" }\n'],
    ['CMakeLists.txt', 'project(toy)\nenable_testing()\nadd_test(NAME toy COMMAND toy)\n'],
    ['notes.txt', 'Notes.\n'],
  ] as const)
    writeFileSync(at(path), text);
  git('add', '--all');
  git('commit', '--quiet', '--message', 'without');
  const without = git('rev-parse', 'HEAD').trim();
  const stage = (path: string) => git('add', '--', path);
  const add = (path: string, text = '\nMine.\n') => appendFileSync(at(path), text);
  const swap = (path: string, from: string, to: string) =>
    writeFileSync(at(path), read(path).replaceAll(from, to));
  const settings = '.claude/settings.json';
  const skill = '.claude/skills/temrax-spec/SKILL.md';
  const more = /temrax\.config\.json already held changes .* look at it first\./u;
  /** The file that stays out, what happens between `init` and the command, and what waits afterwards. */
  const cases: readonly (readonly [string | null, () => void, string?])[] = [
    [null, () => {}],
    [null, () => stage('.')],
    ['AGENTS.md', () => add('AGENTS.md'), ' M AGENTS.md'],
    ['AGENTS.md', () => (add('AGENTS.md'), stage('AGENTS.md')), 'M  AGENTS.md'],
    // A blank line, another line end and a line taken out are changes, too.
    ['AGENTS.md', () => add('AGENTS.md', '\n'), ' M AGENTS.md'],
    ['AGENTS.md', () => swap('AGENTS.md', '\n', '\r\n'), ' M AGENTS.md'],
    ['AGENTS.md', () => swap('AGENTS.md', '# Rules\n', ''), ' M AGENTS.md'],
    // Another version is staged than the one in the folder, which setup wrote.
    [
      'AGENTS.md',
      () => {
        const ours = read('AGENTS.md');
        add('AGENTS.md');
        stage('AGENTS.md');
        writeFileSync(at('AGENTS.md'), ours);
      },
      'MM AGENTS.md',
    ],
    [
      'AGENTS.md',
      () => git('rm', '--quiet', '--cached', 'AGENTS.md'),
      'D  AGENTS.md\n?? AGENTS.md',
    ],
    ['CLAUDE.md', () => add('CLAUDE.md'), ' M CLAUDE.md'],
    ['GEMINI.md', () => add('GEMINI.md'), ' M GEMINI.md'],
    [skill, () => add(skill), `?? ${skill}`],
    ['.cmake/temrax-ctest.cmake', () => add('.cmake/temrax-ctest.cmake', '# Mine.\n')],
    [settings, () => (swap(settings, '"opus"', '"fable"'), stage(settings)), `M  ${settings}`],
    // Setup cannot read this one any more.
    [settings, () => add(settings, '}'), ` M ${settings}`],
    ...(process.platform === 'win32'
      ? []
      : ([
          ['AGENTS.md', () => chmodSync(at('AGENTS.md'), 0o755), ' M AGENTS.md'],
          [
            skill,
            () => {
              renameSync(at(skill), at('elsewhere.md'));
              symlinkSync(at('elsewhere.md'), at(skill));
            },
            `?? ${skill}\n?? elsewhere.md`,
          ],
        ] as const)),
    // Files that are none of the setup's, in each state.
    [null, () => (writeFileSync(at('new.txt'), 'New.\n'), stage('new.txt')), 'A  new.txt'],
    [null, () => git('mv', 'notes.txt', 'renamed.txt'), 'R  notes.txt -> renamed.txt'],
    [null, () => git('rm', '--quiet', 'notes.txt'), 'D  notes.txt'],
    [null, () => add('notes.txt'), ' M notes.txt'],
  ];
  const startOver = async () => {
    git('reset', '--quiet', '--hard', without);
    git('clean', '--quiet', '-dfx');
    const { exit, text } = await project.run('init', '--repository', folder);
    assert.equal(exit, EXIT.passed, text);
    return (JSON.parse(text) as { changed: string[] }).changed.toSorted();
  };
  for (const [index, [path, change, waiting = path ? `?? ${path}` : '']] of cases.entries()) {
    const changed = await startOver();
    if (path) assert.ok(changed.includes(path), path);
    change();
    const left = path === null ? null : read(path);
    const answer = await apply(project, ...review, '--writers', 'claude');
    const [, first, commit] = /\n {2}(git add .*)\n {2}(git commit -m "Set up Temrax" .*)\n/u.exec(
      answer,
    )!;
    runPrinted(folder, first!);
    runPrinted(folder, commit!, 'cmd');
    const inCommit = git('show', '--name-only', '--no-renames', '--format=', 'HEAD').trim();
    const expected = changed.filter((name) => name !== path);
    assert.deepEqual(inCommit.split('\n').toSorted(), expected, `${index}: ${answer}`);
    const [, named] =
      /Check: A change that is not from temrax init is in (.*), so/u.exec(answer) ?? [];
    assert.equal(named ?? null, path, String(index));
    if (path) assert.equal(read(path), left);
    const status = git('status', '--porcelain', '--untracked-files=all').trimEnd();
    assert.equal(status, waiting, String(index));
    assert.doesNotMatch(answer, more);
  }

  // Git stores the same with either line end when it converts them.
  git('config', 'core.autocrlf', 'input');
  await startOver();
  swap('AGENTS.md', '\n', '\r\n');
  assert.doesNotMatch(
    await apply(project, ...review, '--writers', 'claude'),
    /not from temrax init is/u,
  );
  git('config', 'core.autocrlf', 'false');
  // The configuration goes along as a whole, so other changes in it get a sentence.
  assert.ok((await startOver()).includes('temrax.config.json'));
  swap('temrax.config.json', '"single-user"', '"single-user" ');
  const [first, second] = [
    await apply(project, ...review, '--writers', 'claude'),
    await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high'),
  ];
  for (const answer of [first, second]) assert.match(answer, more);
  // Calls that lead to one result are no other change. The version of init may be staged, too.
  await startOver();
  for (const effort of ['xhigh', 'high', 'high', 'xhigh'])
    assert.doesNotMatch(
      await apply(
        project,
        ...review,
        '--writers',
        'claude',
        '--reviewers',
        `gpt-6.1-sol:${effort}`,
      ),
      more,
    );
  await startOver();
  stage('.');
  for (const effort of ['xhigh', 'xhigh'])
    assert.doesNotMatch(
      await apply(
        project,
        ...review,
        '--writers',
        'claude',
        '--reviewers',
        `gpt-6.1-sol:${effort}`,
      ),
      more,
    );
  // So does each state in which these commands would replace what somebody staged, or commit other bytes.
  const own = 'temrax.config.json';
  const staged = (text: string) => {
    const ours = read(own);
    writeFileSync(at(own), text);
    stage(own);
    writeFileSync(at(own), ours);
  };
  for (const change of [
    () => staged('{}\n'),
    // The same words in another layout, in the folder as well.
    () => (writeFileSync(at(own), JSON.stringify(JSON.parse(read(own)))), stage(own)),
    () => (stage(own), git('update-index', '--chmod=+x', own)),
    () => swap(own, '\n', '\r\n'),
    () => {
      const ours = read(own);
      rmSync(at(own));
      git('mv', 'notes.txt', own);
      writeFileSync(at(own), ours);
    },
    () => {
      const ours = read(own);
      rmSync(at(own));
      mkdirSync(at(own));
      writeFileSync(at(`${own}/inside.txt`), 'Mine.\n');
      stage(own);
      rmSync(at(own), { recursive: true });
      writeFileSync(at(own), ours);
    },
  ]) {
    await startOver();
    change();
    assert.match(await apply(project, ...review, '--writers', 'claude'), more, String(change));
  }
  // On a system that takes both for one name another one is staged in other letters.
  await startOver();
  git('config', 'core.ignorecase', 'true');
  const [id] = git('hash-object', '-w', 'notes.txt').split('\n');
  git('update-index', '--add', '--cacheinfo', `100644,${id},claude.md`);
  assert.match(
    await apply(project, ...review, '--writers', 'claude'),
    /Check: A change that is not from temrax init is in CLAUDE\.md, so/u,
  );
  git('config', '--unset', 'core.ignorecase');
  // A file of setup below a name that is a file in the index or in the last commit.
  await startOver();
  renameSync(at('.agents'), at('kept'));
  writeFileSync(at('.agents'), 'Mine.\n');
  stage('.agents');
  rmSync(at('.agents'));
  renameSync(at('kept'), at('.agents'));
  assert.match(
    await apply(project, ...review, '--writers', 'claude'),
    /Check: A change that is not from temrax init is in \.agents\/skills\/temrax-spec\/SKILL\.md, \.agents/u,
  );
  // Git ignores everything of the setup. A commit without names would take what is staged.
  await startOver();
  writeFileSync(at('.git/info/exclude'), 'temrax.config.json\n');
  const nothing = await apply(project, ...review, '--writers', 'claude');
  assert.doesNotMatch(nothing, /git (?:add|commit|push)/u);
  assert.match(
    nothing,
    /Not in effect yet\. Git ignores temrax\.config\.json, so it cannot come to /u,
  );
  writeFileSync(at('.git/info/exclude'), '');
  await startOver();
  assert.doesNotMatch(await apply(project, ...review, '--writers', 'claude'), more);
  stage('temrax.config.json');
  git('commit', '--quiet', '--message', 'Set up Temrax');
  assert.doesNotMatch(await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high'), more);
  assert.doesNotMatch(await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:medium'), more);
  swap(own, '"single-user"', '"single-user" ');
  assert.match(await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high'), more);
});

test('the end of the QA plans gives an agent by hand nothing, whatever its name is', async (t) => {
  for (const role of ['review', 'second-review', 'by-hand']) {
    const file = { ...example(), schemaVersion: 10 };
    file.router.assignments = [
      { role, profiles: ['openai-review'] },
      { role: 'qa-engineer', profiles: ['claude-second'] },
    ];
    file.models.push(second);
    file.review = { familyPolicy: [{ role, policy: 'other-family' }] };
    file.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
    file.security.providerData = [
      { provider: 'anthropic', operations: ['qa'], sides: ['base'], attachments: false },
    ];
    const project = makeProject(t, file);
    assert.doesNotMatch(await apply(project, '--setup', 'verify'), /may receive/u);
    const left = fileOf(project);
    assert.deepEqual(left.router.assignments, [{ role, profiles: ['openai-review'] }]);
    assert.deepEqual([left.review, left.security, left.qa], [file.review, undefined, undefined]);
  }

  // The other way round: a review turns on where an agent by hand is called like the one that plans.
  const named = { ...example(), schemaVersion: 10, qa: { required: [] } };
  named.router.assignments.push({ role: 'qa-engineer', profiles: ['openai-review'] });
  named.review.familyPolicy.push({ role: 'qa-engineer', policy: 'other-family' });
  const project = makeProject(t, named);
  await apply(project, ...review, '--reviewers', 'gpt-6.1-sol:high');
  assert.deepEqual(fileOf(project).router.assignments[1], named.router.assignments[1]);
  assert.deepEqual(fileOf(project).review.familyPolicy, named.review.familyPolicy);
});

test('an agent by hand keeps what it needs, and neither more nor the review of the others', async (t) => {
  // It lacks a release of its own. That is no reason to keep the review.
  const lacking = example();
  lacking.models.push(second);
  lacking.router.assignments.push({ role: 'by-hand', profiles: ['claude-second'] });
  lacking.review.familyPolicy.push({ role: 'by-hand', policy: 'other-family' });
  const project = makeProject(t, lacking);
  assert.match(await apply(project, '--setup', 'verify'), /Check: Review turns off\./u);

  // It reviews with the provider that also wrote the QA plans. The release for plans ends with them.
  const planned = structuredClone(lacking);
  planned.schemaVersion = 8;
  planned.router.assignments.push({ role: 'qa-engineer', profiles: ['claude-second'] });
  planned.review.familyPolicy.push({ role: 'qa-engineer', policy: 'any' });
  planned.qa = { required: [{ role: 'qa-engineer', paths: 'repository' }] };
  const [openai] = planned.security.providerData;
  planned.security.providerData.push({
    ...openai,
    provider: 'anthropic',
    operations: ['qa', 'review'],
  });
  project.write(planned);
  await apply(project, ...review);
  assert.deepEqual(fileOf(project).security.providerData, [
    openai,
    { ...openai, provider: 'anthropic' },
  ]);
});

test('what the reader of Temrax refuses is left as it is, and Git is asked before the write', async (t) => {
  const project = makeProject(t, example());
  const good = readFileSync(place(project));
  const bytes = (...values: number[]) => Buffer.concat([Buffer.from(values), good]);
  // In a pattern every text is valid, so only the bytes are wrong.
  const secret = { ...example(), security: { ...example().security, exclude: ['priv\u00e9/**'] } };
  const broken = Buffer.from(JSON.stringify(secret, null, 2), 'latin1');
  for (const [what, content] of [
    ['a byte order mark', bytes(0xef, 0xbb, 0xbf)],
    ['bytes that are no UTF-8', broken],
    ['a version before 7', Buffer.from(good.toString().replace(': 7,', ': 6,'))],
  ] as const) {
    writeFileSync(place(project), content);
    const { exit, text } = await call(project, '--setup', 'verify');
    assert.equal(exit, EXIT.refused, what);
    assert.equal(JSON.parse(text).refusal, 'config_refused', what);
    assert.ok(readFileSync(place(project)).equals(content), what);
  }
  // The same pattern in UTF-8.
  project.write(secret);
  await apply(project, '--setup', 'verify');
  writeFileSync(place(project), good);
  linkSync(place(project), join(project.root, 'elsewhere.json'));
  assert.equal((await refused(project, '--setup', 'verify')).refusal, 'config_refused');
  rmSync(join(project.root, 'elsewhere.json'));

  // The last commit holds a file that nobody can read. The present one is right.
  const git = (...args: string[]) =>
    execFileSync(
      gitPath(),
      [
        ...['-C', project.folder, '-c', 'user.name=Example'],
        ...['-c', 'user.email=e@example.invalid', ...args],
      ],
      { stdio: 'pipe' },
    );
  writeFileSync(place(project), Buffer.from([0x7b, 0xe9, 0x7d]));
  git('commit', '--quiet', '--all', '--message', 'broken');
  writeFileSync(place(project), good);
  assert.match(await apply(project, '--setup', 'verify'), /Not in effect yet\. To bring the file/u);
});
