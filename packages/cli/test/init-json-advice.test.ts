import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
import type { Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const setupFiles = [
  'temrax.config.json',
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/settings.json',
  ...['spec', 'define', 'ship'].flatMap((name) => [
    `.claude/skills/temrax-${name}/SKILL.md`,
    `.agents/skills/temrax-${name}/SKILL.md`,
    `.agents/skills/temrax-${name}/agents/openai.yaml`,
  ]),
];

for (const [script, command, report] of [
  [
    'node --test',
    'node --test --test-reporter=junit --test-reporter-destination={reports}/node.xml',
    '{reports}/node.xml',
  ],
  ['tap', 'node trial-reporter.cjs {reports}/tap.xml', '{reports}/tap.xml'],
] as const) {
  test(`init gives a piped reader the working Git command for ignored setup files (${script})`, async (t) => {
    const files = {
      'package.json': JSON.stringify({ scripts: { test: script } }),
      '.gitignore': '/*\n!/.gitignore\n!/package.json\n',
    };
    const options = ['--test-command', command, '--test-reports', report];
    const interactive = project(t, files);
    assert.equal((await interactive.init(...options)).exit, EXIT.passed);
    const shown = interactive.shown();
    assert.match(shown, /"\/\*" in \.gitignore, line 1/u);
    const { folder } = project(t, files);
    const { host, lines } = makeHost(t);
    assert.equal(await run(['init', '--repository', folder, ...options], host), EXIT.passed);
    assert.equal(lines.length, 1);
    const answer = JSON.parse(lines[0]!);
    assert.deepEqual(answer.ignored, setupFiles);
    assert.doesNotMatch(lines[0]!, /in \.gitignore, line 1/u);
    const advice = answer.notes?.find((line: string) => line.includes('git add --force'));
    assert.ok(advice && shown.includes(advice));
    const args = /git (add --force .*)$/u.exec(advice)![1]!.split(' ');
    assert.deepEqual(args, ['add', '--force', ...setupFiles]);
    const staged = () => git(folder, ['diff', '--cached', '--name-only']);
    assert.equal(staged(), '');
    git(folder, ['add', '-A']);
    assert.equal(staged(), '');
    git(folder, args);
    assert.deepEqual(staged().split('\n').sort(), [...setupFiles].sort());
  });
}

test('init gives no force-add advice when Git includes the setup files', async (t) => {
  const one = project(t, { 'package.json': '{}' });
  const { exit, answer } = await one.init();
  assert.equal(exit, EXIT.passed);
  assert.equal(answer.ignored, undefined);
  assert.doesNotMatch(JSON.stringify(answer) + one.shown(), /git add --force/u);
  git(one.folder, ['add', '-A']);
  assert.ok(git(one.folder, ['diff', '--cached', '--name-only']).includes('temrax.config.json'));
});

test('init keeps pre-existing ignored settings out of the Git command, even when it extends them', async (t) => {
  const personal = ['.claude/settings.json', 'CLAUDE.md'];
  const skills = ['spec', 'define', 'ship'].map((name) => `.claude/skills/temrax-${name}/SKILL.md`);
  for (const piped of [true, false]) {
    const one = project(t, {
      'package.json': '{}',
      '.gitignore': '.claude/\nCLAUDE.md\n',
      'AGENTS.md': '# Existing instructions\n',
    });
    writeFileSync(join(one.folder, 'wip.txt'), 'draft\n');
    mkdirSync(join(one.folder, '.claude'));
    writeFileSync(join(one.folder, '.claude/settings.json'), '{"env":{"DEMO":"private-marker"}}\n');
    writeFileSync(join(one.folder, 'CLAUDE.md'), 'Personal instructions\n');
    const { host, lines } = makeHost(t);
    const result = piped
      ? {
          exit: await run(['init', '--repository', one.folder], host),
          answer: JSON.parse(lines.at(-1)!),
        }
      : await one.init();
    assert.equal(result.exit, EXIT.passed);
    const { answer } = result;
    const shown = one.shown();
    assert.doesNotMatch(JSON.stringify(answer) + shown, /private-marker/u);
    assert.match(
      readFileSync(join(one.folder, '.claude/settings.json'), 'utf8'),
      /private-marker/u,
    );
    assert.match(answer.note, /commit only these setup files: .*temrax\.config\.json/u);
    assert.ok(answer.note.includes('AGENTS.md'));
    assert.ok(!answer.note.includes('wip.txt'));
    if (!piped) assert.ok(shown.includes(answer.note));
    for (const file of personal) {
      assert.ok(!answer.note.includes(file), answer.note);
      assert.ok(answer.extended.includes(file), file);
      assert.ok(answer.ignored.includes(file), file);
    }
    const command = `git add --force ${skills.join(' ')}`;
    for (const output of [answer.notes.join('\n'), ...(piped ? [] : [shown])]) {
      assert.deepEqual(output.match(/git add .*$/gmu), [command]);
      for (const file of personal) {
        assert.ok(output.includes(`${file} existed before and is ignored by Git.`));
      }
    }
    git(one.folder, command.split(' ').slice(1));
    assert.deepEqual(
      git(one.folder, ['diff', '--cached', '--name-only']).split('\n').sort(),
      [...skills].sort(),
    );
  }
});

test('init suggests no command for previously created files on a second setup', async (t) => {
  const one = project(t, { 'package.json': '{}', '.gitignore': 'temrax.config.json\n' });
  assert.equal((await one.init()).exit, EXIT.passed);
  assert.match(one.shown(), /git add --force temrax\.config\.json/u);
  const { exit, answer } = await one.init();
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(answer.ignored, ['temrax.config.json']);
  const shown = one.shown();
  assert.doesNotMatch(JSON.stringify(answer) + shown, /git add --force/u);
  assert.match(
    answer.notes.join('\n'),
    /temrax\.config\.json existed before and is ignored by Git\./u,
  );
});

for (const rule of ['review', 'qa', 'checks', 'a type check', 'defaults']) {
  test(`init protects saved settings in upgrade advice (${rule})`, async (t) => {
    const devDependencies = { vitest: '4.0.0', typescript: '5.9.3' };
    const saved = JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        ...(rule === 'checks' ? { stack: { adapter: 'node', checks: ['typecheck'] } } : {}),
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
      ...(rule === 'review'
        ? { review: { required: [{ role: 'code-review', paths: 'repository' }] } }
        : {}),
      ...(rule === 'qa' ? { qa: { required: [{ role: 'qa', paths: 'repository' }] } } : {}),
    });
    const one = project(t, {
      'temrax.config.json': saved,
      'lib/a.test.js': 'import { test } from "vitest"; test("name", () => {});\n',
      'lib/a.ts': 'export const sum = 0;\n',
      // The new commands would end the type check that the Node adapter runs for this file.
      ...(rule === 'defaults' ? {} : { 'tsconfig.json': '{"compilerOptions":{"noEmit":true}}\n' }),
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run --reporter=verbose', typecheck: 'tsc --noEmit' },
        devDependencies,
      }),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: {
          '': { devDependencies },
          'node_modules/typescript': {
            version: '5.9.3',
            integrity: 'sha512-' + Buffer.alloc(64).toString('base64'),
            resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
            bin: { tsc: 'bin/tsc' },
          },
        },
      }),
    });
    const { exit, answer } = await one.init();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(readFileSync(join(one.folder, 'temrax.config.json'), 'utf8'), saved);
    for (const output of [JSON.stringify(answer), one.shown()]) {
      if (rule === 'defaults') {
        assert.match(output, /delete temrax\.config\.json and run temrax init again/u);
        assert.match(output, /discards all saved settings/u);
      } else {
        assert.doesNotMatch(output, /delete temrax\.config\.json/u);
      }
    }
  });
}

const examples: readonly [Files, readonly string[], ...string[]][] = [
  [
    {
      'go.mod': 'module example.org/x\n\ngo 1.18\n',
      'x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
    },
    ['Run `go version`'],
  ],
  [
    {
      'Cargo.toml': '[package]\nname = "sum"\nversion = "0.1.0"\nedition = "2021"\n',
      'Cargo.lock': 'version = 4\n',
      'src/lib.rs': '#[test]\nfn sum() {}\n',
    },
    ['Rust tests run with cargo nextest'],
  ],
  [
    {
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run --reporter=verbose' },
        devDependencies: { vitest: '4.0.0' },
      }),
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'temrax.config.json': JSON.stringify({
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }),
    },
    ['Temrax kept your existing'],
  ],
  [
    {
      'pyproject.toml': '[project]\nname = "demo"\nversion = "0.1.0"\n',
      'tests/test_demo.py': 'def test_ok():\n    assert True\n',
      '.venv/pyvenv.cfg': 'home = ..\n',
    },
    ['The Python virtual environment'],
  ],
  [
    { 'check.sh': '#!/bin/sh\n' },
    ['Tracked wrapper', 'Git has to ignore the test reports'],
    '--test-command',
    './check.sh',
    '--test-reports',
    'results/*.xml',
  ],
];

for (const [files, starts, ...options] of examples) {
  test(`init JSON and terminal give the same advice for ${Object.keys(files)[0]}`, async (t) => {
    const one = project(t, files);
    const { exit, answer } = await one.init(...options);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    const shown = one.shown().split('\n');
    const full = project(t, files);
    const json = await full.init('--json', ...options);
    assert.equal(json.exit, EXIT.passed, JSON.stringify(json.answer));
    assert.equal(full.shown(), '');
    for (const start of starts) {
      const sentence = shown.find((line) => line.startsWith(start));
      assert.ok(sentence, shown.join('\n'));
      assert.ok(answer.notes?.includes(sentence), sentence);
      assert.ok(json.answer.notes?.includes(sentence), sentence);
    }
  });
}
