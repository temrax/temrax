import assert from 'node:assert/strict';
import test from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { commands } from '../src/presets/go.ts';
import { javaSetupNotes } from '../src/presets/java-gradle-settings.ts';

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
