import assert from 'node:assert/strict';
import test from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { commands } from '../src/presets/go.ts';
import { javaSetupNotes } from '../src/presets/java-gradle-settings.ts';
import { commands as javascript } from '../src/presets/javascript.ts';

import { ignoredNote } from '../src/init-advice.ts';
import { commands as dart } from '../src/presets/dart.ts';
import { commands as elixir } from '../src/presets/elixir.ts';
import { inFolder } from '../src/presets/index.ts';
import { folderExample } from '../src/presets/javascript-project.ts';

test('an ignored setup file is one Git argument or the message names it without a command', () => {
  const note = (name: string) => ignoredNote([{ name, rule: '.gitignore:2' }], [name]);
  assert.match(note('app & tools/setup'), /git add --force "app & tools\/setup"/u);
  for (const name of ['$app/setup', '-n', 'a"b', 'x%y', 'app!/setup']) {
    assert.ok(note(name).includes(name));
    assert.doesNotMatch(note(name), /git add/u);
  }
});

test('a nested example joins both parts before printing or declining the folder', () => {
  const line = 'Run `temrax init --test-command "mix test" --test-folder "test app"`.';
  assert.match(inFolder(line, 'tools'), /--test-folder "tools\/test app"/u);
  for (const folder of ['-tools', 'a$dir', 'a"b', 'x%y', 'app!']) {
    const advice = inFolder(line, folder);
    assert.ok(advice.includes(folder + '/test app'));
    assert.doesNotMatch(advice, /temrax init|--test-command "/u);
  }
});

test('a JavaScript folder is a single word even in cmd or named without an example', () => {
  assert.match(folderExample('jest', 'my app'), /--test-folder "my app"/u);
  for (const name of ['x$y', '-app', 'a"b', 'x%y']) {
    const advice = folderExample('jest', name);
    assert.ok(advice.includes(name));
    assert.doesNotMatch(advice, /--test-command "/u);
  }
});

for (const [preset, files] of [
  [dart, ['pubspec.yaml', 'test/app_test.dart']],
  [elixir, ['mix.exs', 'test/app_test.exs']],
] as const) {
  test(`${files[0]} gives cmd a usable example or names the folder`, () => {
    const note = (folder: string) => {
      const answer = preset({ paths: files.map((p) => folder + '/' + p), read: () => '' });
      if (typeof answer === 'string') assert.fail(answer);
      return answer.notRun![0]!.reason;
    };
    assert.match(
      note('my app'),
      /temrax init --test-folder "my app" --test-command "[^"]+" --test-reports "/u,
    );
    for (const name of ['x$y', '-app', 'a"b', 'x%y']) {
      const advice = note(name);
      assert.ok(advice.includes(name));
      assert.doesNotMatch(advice, /temrax init/u);
    }
  });
}

function turboAdvice(
  name: string | null,
  test = 'turbo run test',
  deps = name === null ? [] : ['^' + name],
) {
  const scripts: Record<string, string> = { test };
  if (name !== null) scripts[name] = deps.includes('^' + name) ? 'turbo run build' : 'tsc';
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      private: true,
      scripts,
      devDependencies: { turbo: '2.5.0', vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'turbo.json': JSON.stringify({ tasks: { generate: {}, lint: {}, test: { dependsOn: deps } } }),
    'packages/a/package.json': JSON.stringify({
      name: '@app/a',
      scripts: { test: 'vitest run', build: 'tsc', generate: 'tsc -b', lint: 'eslint .' },
    }),
  };
  const answer = javascript({
    paths: Object.keys(files).sort(),
    read: (file) => files[file] ?? null,
  });
  if (typeof answer === 'string') assert.fail(answer);
  return answer.notRun!.map(({ reason }) => reason).join('\n');
}

test('Turbo names are one shell word and unsuitable names stay in prose', () => {
  assert.match(turboAdvice('build tools'), /pnpm exec turbo run "build tools"/u);
  assert.match(
    turboAdvice('build tools', 'turbo run test', ['//#build tools']),
    /pnpm run "build tools"/u,
  );
  assert.match(turboAdvice('build'), /pnpm run build/u);
  for (const name of ['build$tools', '-clean', '100%build', 'bang!task']) {
    const advice = turboAdvice(name);
    assert.ok(advice.includes(name));
    assert.doesNotMatch(advice, /pnpm (?:run|exec)/u);
  }
});

test('Turbo distinguishes same-package and upstream tasks from explicit root scripts', () => {
  for (const dep of ['generate', '^generate']) {
    const advice = turboAdvice('generate', 'turbo run test', [dep]);
    assert.match(advice, /pnpm exec turbo run generate`/u);
    assert.doesNotMatch(advice, /pnpm run generate/u);
  }
  assert.match(turboAdvice('generate', 'turbo run test', ['//#generate']), /pnpm run generate`/u);
  assert.doesNotMatch(turboAdvice(null, 'turbo run test', ['//#generate']), /pnpm (?:run|exec)/u);
});

test('Turbo names every required task and never substitutes an unrelated root build', () => {
  for (const root of ['build', null]) {
    const advice = turboAdvice(root, 'turbo run test', ['generate', 'lint']);
    assert.match(advice, /pnpm exec turbo run generate lint` before temrax deliver/u);
    assert.doesNotMatch(advice, /pnpm run build/u);
  }
  assert.match(
    turboAdvice('build', 'turbo run test', ['generate']),
    /pnpm exec turbo run generate`/u,
  );
  assert.match(
    turboAdvice(null, 'turbo run test', ['^generate', 'lint tools']),
    /turbo run generate "lint tools"/u,
  );
  for (const name of ['lint$task', '-clean', '//#tools']) {
    const advice = turboAdvice('build', 'turbo run test', ['generate', name]);
    assert.ok(advice.includes(name));
    assert.doesNotMatch(advice, /pnpm (?:run|exec)/u);
  }
});

test('workspace prerequisites are separate steps even in Windows PowerShell', () => {
  const advice = turboAdvice('build', 'pnpm -r build && turbo run build && turbo run test');
  assert.match(advice, /pnpm -r build/u);
  assert.match(advice, /turbo run build/u);
  assert.doesNotMatch(advice, /pnpm -r build && turbo run build/u);
});

test('JavaScript setup advice preserves the nested test argument or names the file in prose', () => {
  function advice(name: string) {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        scripts: { test: "node --test 'dist/test/" + name + ".js'" },
        devDependencies: { typescript: '5.8.2' },
      }),
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'tsconfig.json': '{"compilerOptions":{"outDir":"dist"}}',
      'test/main.test.ts': 'export {}',
    };
    const result = javascript({
      paths: Object.keys(files).sort(),
      read: (file) => files[file] ?? null,
    });
    assert.equal(typeof result, 'string');
    return String(result);
  }
  for (const name of ['a b', 'a&b', 'a;b']) {
    const text = advice(name);
    const line = /--test-command "([^"]+)"/u.exec(text)?.[1];
    assert.ok(line, text);
    assert.equal(commandWords(line)?.at(-1), 'dist/test/' + name + '.js');
  }
  for (const name of ['a$label', '100%done', 'bang!test']) {
    const text = advice(name);
    assert.ok(text.includes(name), text);
    assert.doesNotMatch(text, /--test-command "/u);
  }
});

function goAdvice(module: string, suite: string) {
  const answer = commands({
    paths: [
      module + '/go.mod',
      module + '/unit/main_test.go',
      module + '/' + suite + '/main_test.go',
    ].sort(),
    read: () => 'package p\nfunc TestDemo(t *testing.T) {}\n',
  });
  if (typeof answer === 'string') assert.fail(answer);
  return answer.notRun![0]!.reason;
}

test('Go keeps the module and the omitted suite as separate arguments inside --test-command', () => {
  const reason = goAdvice('client tools', 'e2e-a&b');
  const line = /--test-command "([^"]+)" --test-format go-json --test-reports stdout/u.exec(
    reason,
  )?.[1];
  assert.ok(line, reason);
  assert.deepEqual(commandWords(line), [
    'go',
    '-C',
    'client tools',
    'test',
    '-json',
    './e2e-a&b/...',
  ]);
  assert.match(goAdvice('client', 'e2e'), /"go -C client test -json \.\/e2e\/\.\.\."/u);
});

test('Go names the omitted suite when a word cannot survive both parsers', () => {
  for (const name of ["a'b", 'a"b', 'a\nb', 'a$b', 'a`b', '-a', 'a’b']) {
    const reason = goAdvice(name, 'e2e');
    assert.doesNotMatch(reason, /--test-command|[\r\n]/u);
    assert.ok(reason.includes(JSON.stringify(name + '/e2e')), reason);
  }
  assert.doesNotMatch(goAdvice('client', 'e2e-$suite'), /--test-command/u);
});

function gradleAdvice(name: string, folder: string) {
  const files: Record<string, string> = {
    'settings.gradle': `include '${name}'\nproject(':${name}').projectDir = file('${folder}')\n`,
    [folder + '/build.gradle']: "plugins { id 'com.github.node-gradle.node' }",
  };
  const defaults = { format: 'junit-xml', reports: 'stdout' } as const;
  return javaSetupNotes(
    [
      { ...defaults, name: 'backend', tool: 'gradle' },
      { ...defaults, name: 'frontend', tool: 'node', cwd: folder },
    ],
    Object.keys(files),
    (path) => files[path] ?? null,
  )[0]!;
}

test('Gradle excludes the declared task even when the frontend directory has a different name', () => {
  assert.match(gradleAdvice('apps:ui', 'client tools'), /-x :apps:ui:test\)/u);
  const reason = gradleAdvice('front end', 'client');
  assert.match(reason, /frontend tasks/u);
  assert.doesNotMatch(reason, /-x /u);
});
