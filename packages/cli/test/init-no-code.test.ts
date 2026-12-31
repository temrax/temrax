// A new project often starts with nothing but a text of requirements. Planning needs no test, a delivery does.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { isDocument } from '../src/init-advice.ts';
import { EXIT } from '../src/outcome.ts';
import { skillFiles } from '../src/skills.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const TEXT = { 'REQUIREMENTS.md': 'Students reserve a camera for a pick-up day.\n' };
const DOCUMENTS = {
  ...TEXT,
  'README.md': '# Gear desk\n',
  '.gitignore': 'node_modules/\n',
  LICENSE: 'MIT\n',
  '.github/CODEOWNERS': '* @desk\n',
  '.github/ISSUE_TEMPLATE/bug.yml': 'name: Bug\n',
  'docs/input/Interview 1.docx': 'invented',
  'docs/input/.gitkeep': '',
};
const PROJECT = {
  'package.json': '{"name":"gear","type":"module","scripts":{"test":"node --test"}}\n',
  'test/start.test.js': "import test from 'node:test';\ntest('the project starts', () => {});\n",
};
const LATER =
  'Temrax delivers nothing before a test runs here, so keep the plan\'s pull request open. Once the user has chosen the technology, commit the smallest project with one running test to the default branch and run "temrax init" again. Then deliver the plan first.';
const FIRST = `Temrax found no code here yet, so it set up planning only. Commit these files to the default branch, then use temrax-spec to turn the requirements into a plan. ${LATER}`;
const AGAIN = `Temrax still finds no code here. Planning is set up: use temrax-spec to turn the requirements into a plan. ${LATER}`;
const NO_CODE_YET =
  ' If there is no code yet, first commit the smallest project with one running test and run "temrax init" again.';

test('a repository with only documents gets the planning commands, and the first test adds the rest', async (t) => {
  for (const files of [TEXT, DOCUMENTS]) {
    const p = project(t, files);
    const configuration = join(p.folder, 'temrax.config.json');
    const first = await p.init();
    assert.equal(first.exit, EXIT.passed, JSON.stringify(first.answer));
    assert.equal(first.answer.stack, 'unknown');
    assert.equal(first.answer.message, FIRST);
    assert.equal(first.answer.hint, undefined);
    assert.ok(p.shown().endsWith(FIRST));
    assert.equal(existsSync(configuration), false);
    for (const name of ['AGENTS.md', ...skillFiles.map((file) => file.name)])
      assert.ok(first.answer.changed.includes(name), name);
    // A later session never saw this answer, so SPEC itself says what comes before the first landing.
    assert.match(
      readFileSync(join(p.folder, '.claude/skills/temrax-spec/SKILL.md'), 'utf8'),
      /has no `temrax\.config\.json`, nothing can land: .*run `temrax init` there/su,
    );

    commitAll(p.folder, {});
    const again = await p.init();
    assert.equal(again.exit, EXIT.passed);
    assert.deepEqual(again.answer.changed, []);
    assert.equal(again.answer.message, AGAIN);
    assert.ok(p.shown().endsWith(AGAIN));

    commitAll(p.folder, PROJECT);
    const ready = await p.init();
    assert.equal(ready.exit, EXIT.passed, JSON.stringify(ready.answer));
    assert.equal(ready.answer.stack, 'node');
    assert.deepEqual(ready.answer.changed, ['temrax.config.json']);
    assert.equal(ready.answer.message, undefined);
  }
});

// Each kind of file in a start folder beside its nearest neighbor that can hold code.
const KINDS: readonly (readonly [string, readonly string[], readonly string[]])[] = [
  [
    'texts',
    ['REQUIREMENTS.markdown', 'a.md', 'a.txt', 'a.rst', 'a.adoc', 'a.asciidoc', 'a.rtf', 'a.eml'],
    ['a.mdx', 'a.html', 'a.tex', 'a.org', 'a.ipynb', 'src/CMakeLists.txt', 'a.msg'],
  ],
  [
    'office files',
    [
      'a.pdf',
      'a.doc',
      'a.docx',
      'a.xls',
      'a.xlsx',
      'a.csv',
      'a.tsv',
      'a.ppt',
      'a.pptx',
      'a.odt',
      'a.ods',
    ].concat(['a.odp', 'a.odg', 'a.pages', 'a.numbers', 'a.vsd', 'a.vsdx', 'a.mpp']),
    ['a.docm', 'a.xlsm', 'a.pptm', 'a.xml', 'a.bpmn', 'a.sql', 'a.key'],
  ],
  [
    'pictures and recordings',
    [
      'mockup.bmp',
      'a.png',
      'a.jpg',
      'a.jpeg',
      'a.gif',
      'a.svg',
      'a.webp',
      'a.avif',
      'a.tif',
      'a.tiff',
    ]
      .concat([
        'a.heic',
        'a.heif',
        'a.ico',
        'a.psd',
        'a.sketch',
        'a.fig',
        'a.drawio',
        'a.excalidraw',
      ])
      .concat(['a.mp3', 'a.m4a', 'a.wav', 'a.mp4', 'a.mov', 'a.webm', 'a.vtt', 'a.srt']),
    ['a.ts', 'a.puml', 'a.zip', 'a.exe', 'a.bmp.js', 'bmp', 'a.png/main'],
  ],
  [
    'names without an ending',
    ['LICENSE', 'docs/README', 'CODEOWNERS'],
    ['Makefile', 'Dockerfile', 'Jenkinsfile', 'bin/gear', 'LICENSE.py'],
  ],
  [
    'settings with a leading dot',
    ['.gitignore', '.editorconfig', '.prettierrc', '.nvmrc', 'docs/.gitkeep', '.gitlab-ci.yml']
      .concat(['.pre-commit-config.yaml', '.prettierrc.json', '.markdownlint-cli2.jsonc'])
      .concat(['.renovaterc.json5', '.taplo.toml', '.flake8.ini', 'src/.tool.properties']),
    [
      'src/.main.zig',
      '.main.zig',
      '.eslintrc.js',
      '.prettierrc.mjs',
      '.deploy.sh',
      '.json.py',
      'tool.json',
    ],
  ],
  [
    'settings in a folder with a leading dot',
    [
      '.github/workflows/ci.yml',
      '.vscode/settings.json',
      '.config/gear.toml',
      '.github/CODEOWNERS',
    ],
    [
      '.github/scripts/label.py',
      '.husky/pre-commit',
      '.config/build.gradle.kts',
      'src/.github/a.yml',
    ],
  ],
];

test('a start folder holds texts, office files, pictures and settings, and none of them is code', async (t) => {
  for (const [kind, documents, code] of KINDS) {
    assert.deepEqual(
      documents.filter((name) => !isDocument(name)),
      [],
      kind,
    );
    assert.deepEqual(code.filter(isDocument), [], kind);
  }
  const all = Object.fromEntries(KINDS.flatMap(([, names]) => names).map((name) => [name, '']));
  const { exit, answer } = await project(t, all).init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.message, FIRST);
});

test('a script behind a leading dot is code, and a setting there is none', async (t) => {
  // Committed with the documents, then as a file that Git does not track yet.
  for (const isCommitted of [true, false]) {
    const init = async (name: string, text: string) => {
      const p = project(t, isCommitted ? { ...TEXT, [name]: text } : TEXT);
      if (!isCommitted) writeFileSync(join(p.folder, name), text);
      const { exit, answer } = await p.init();
      assert.equal(existsSync(join(p.folder, 'AGENTS.md')), exit === EXIT.passed, name);
      return exit === EXIT.passed ? answer.message : answer.refusal;
    };
    assert.equal(await init('.build', '#!/bin/sh\nexit 0\n'), 'stack_unknown');
    assert.equal(await init('.editorconfig', 'root = true\n'), FIRST);
    assert.equal(await init('.gitattributes', '# !\n'), FIRST);
    // Setup never opens a file that may hold secrets, so it cannot tell.
    assert.equal(await init('.env', 'LIMIT=3\n'), 'stack_unknown');
  }
  // What is no ordinary file here cannot be read either, such as a module or a file that is gone.
  const module = project(t, TEXT);
  const head = git(module.folder, ['rev-parse', 'HEAD']);
  git(module.folder, ['update-index', '--add', '--cacheinfo', `160000,${head},.engine`]);
  assert.equal((await module.init()).answer.refusal, 'stack_unknown');
  mkdirSync(join(module.folder, '.engine'));
  assert.equal((await module.init()).answer.refusal, 'stack_unknown');
});

test('one file that is no document keeps the refusal and writes nothing', async (t) => {
  const refused = async (p: ReturnType<typeof project>, ...options: string[]) => {
    const { exit, answer } = await p.init(...options);
    assert.equal(exit, EXIT.refused, JSON.stringify(answer));
    assert.equal(answer.refusal, 'stack_unknown');
    assert.equal(existsSync(join(p.folder, 'AGENTS.md')), false);
    return answer.message as string;
  };
  for (const name of [
    'src/main.zig',
    'src/.main.zig',
    'Makefile',
    'docs/openapi.yaml',
    'index.html',
  ])
    assert.ok(
      (await refused(project(t, { ...DOCUMENTS, [name]: '' }))).endsWith(NO_CODE_YET),
      name,
    );

  // Code that nobody has committed yet is code, too.
  const started = project(t, DOCUMENTS);
  writeFileSync(join(started.folder, 'main.zig'), '');
  await refused(started);

  // Behind a leading dot only settings are no code.
  const hidden = project(t, { ...TEXT, '.github/scripts/test_labels.py': 'def test_a(): pass\n' });
  assert.match(await refused(hidden), /test_labels\.py/u);

  // The required check of a team has nothing to run without a test.
  await refused(project(t, DOCUMENTS), '--team', '--owner', '@acme/dev');
});

test('nothing can be verified while only planning is set up', async (t) => {
  const p = project(t, DOCUMENTS);
  assert.equal((await p.init()).exit, EXIT.passed);
  const base = commitAll(p.folder, {});
  commitAll(p.folder, { 'docs/plan/PLAN.md': '# Plan: the gear desk\n' });
  const { host, lines } = makeHost(t);
  const exit = await run(['verify', 'run', '--repository', p.folder, '--base', base], host);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(exit, EXIT.refused, lines.at(-1));
  assert.equal(answer.refusal, 'configuration_refused');
  assert.match(answer.message, /no temrax\.config\.json.*run temrax init/u);
});

test('an empty repository before its first commit gets no configuration for another technology', async (t) => {
  const p = project(t, {});
  git(p.folder, ['update-ref', '-d', 'HEAD']);
  const { exit, answer } = await p.init();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.message, FIRST);
  assert.equal(answer.changed.includes('temrax.config.json'), false);
  assert.match(readFileSync(join(p.folder, 'AGENTS.md'), 'utf8'), /## SPEC/u);
});
