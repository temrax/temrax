import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { COMMAND_OPTIONS, namedCommands } from '../src/commands/setup.ts';
import { parseOptions } from '../src/options.ts';
import { commands } from '../src/presets/ruby.ts';

function refusal(call: string): string {
  const files: Record<string, string> = {
    Gemfile: 'gem "minitest"\ngem "minitest-junit"\ngem "rake"',
    'test/invoice_test.rb': 'require "minitest/autorun"',
    Rakefile: `Rake::TestTask.new${call} do |t|\n  t.pattern = "test/*_test.rb"\nend\n`,
  };
  const result = commands({ paths: Object.keys(files), read: (path) => files[path] ?? null });
  assert.ok(typeof result === 'string');
  return result;
}

for (const [call, name] of [
  ['("billing")', 'billing'],
  ['("billing:unit")', 'billing:unit'],
  ["('billing-unit')", 'billing-unit'],
  [' "billing:fast-unit"', 'billing:fast-unit'],
  ['(:unit)', 'unit'],
  [' :unit', 'unit'],
  ['()', 'test'],
  ['', 'test'],
] as const) {
  test(`copying the Minitest example for Rake::TestTask.new${call} runs ${name}`, () => {
    const line = /`temrax init ([^`]+)`/u.exec(refusal(call))?.[1];
    assert.ok(line);
    const words = commandWords(line);
    assert.ok(words);
    const setup = namedCommands(parseOptions(words, COMMAND_OPTIONS), {
      committed: true,
      paths: [],
    });
    assert.deepEqual(setup?.commands[0]?.args, [
      'exec',
      'rake',
      name,
      'TESTOPTS=--junit --junit-filename={reports}/minitest.xml',
    ]);
  });
}

test('a dynamic Rake task asks for a command without suggesting a prefix or the default', () => {
  for (const call of [
    '(task_name)',
    '("billing:#{suite}")',
    '("billing" + suffix)',
    ' :unit.to_s',
    '(:unit)\nRake::TestTask.new(task_name)',
  ]) {
    const message = refusal(call);
    assert.match(message, /--test-command/u);
    assert.doesNotMatch(message, /temrax init|bundle exec rake/u);
  }
});
