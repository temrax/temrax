import assert from 'node:assert/strict';
import test from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { commands } from '../src/presets/go.ts';
import { javaSetupNotes } from '../src/presets/java-gradle-settings.ts';
import { commands as javascript } from '../src/presets/javascript.ts';

function turboAdvice(name: string, test = 'turbo run test') {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      private: true,
      scripts: { [name]: 'turbo run build', test },
      devDependencies: { turbo: '2.5.0', vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    'turbo.json': JSON.stringify({ tasks: { test: { dependsOn: ['^' + name] } } }),
    'packages/a/package.json': JSON.stringify({
      name: '@app/a',
      scripts: { test: 'vitest run', build: 'tsc' },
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
  assert.match(turboAdvice('build tools'), /pnpm run "build tools"/u);
  assert.match(turboAdvice('build'), /pnpm run build/u);
  for (const name of ['build$tools', '-clean', '100%build', 'bang!task']) {
    const advice = turboAdvice(name);
    assert.ok(advice.includes(name));
    assert.doesNotMatch(advice, /pnpm run/u);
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
