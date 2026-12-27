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
import { EXIT } from '../src/outcome.ts';
import { example, makeProject, runPrinted, verifyOnly } from './support/agents-world.ts';
import { gitPath } from './support/world.ts';
import { place, fileOf, call, apply, refused, review, second } from './support/agents-kept.ts';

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
