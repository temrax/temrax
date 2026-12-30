// Tests for the Elixir preset (`docs/technologies/elixir.md`).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/elixir.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

test('standard and umbrella Elixir projects with tests name tested packages under notRun', () => {
  const standard = commands(
    project({
      'mix.exs': 'defmodule App.MixProject do end',
      'test/app_test.exs': 'defmodule AppTest do use ExUnit.Case end',
    }),
  );
  assert.equal(typeof standard, 'object');
  if (typeof standard === 'string') return;
  assert.deepEqual(standard.commands, []);
  assert.equal(standard.notRun?.length, 1);
  assert.equal(standard.notRun![0]!.folder, '.');
  assert.equal(standard.notRun![0]!.file, 'mix.exs');
  assert.match(
    standard.notRun![0]!.reason,
    /ExUnit.*junit_formatter.*ExUnit\.configure\(formatters: \[JUnitFormatter, ExUnit\.CLIFormatter\]\).*commit and push the setup with mix\.lock, then run `temrax init --test-command "mix test" --test-reports "_build\/test\/\*\*\/test-junit-report\.xml" --test-environment MIX_HOME --test-environment HEX_HOME`/u,
  );

  const umbrella = commands(
    project({
      'mix.exs': 'defmodule Umbrella.MixProject do end',
      'apps/billing/mix.exs': 'defmodule Billing.MixProject do end',
      'apps/billing/test/billing_test.exs': 'defmodule BillingTest do use ExUnit.Case end',
      'apps/shared/mix.exs': 'defmodule Shared.MixProject do end',
      'apps/shared/lib/shared.ex': 'defmodule Shared do end',
    }),
  );
  assert.equal(typeof umbrella, 'object');
  if (typeof umbrella === 'string') return;
  assert.deepEqual(
    umbrella.notRun?.map((item) => item.folder),
    ['apps/billing'],
  );
  assert.match(umbrella.notRun![0]!.reason, /junit_formatter.*--test-folder apps\/billing/u);
});

test('Elixir project without *_test.exs returns no commands and no notRun', () => {
  assert.deepEqual(
    commands(
      project({
        'mix.exs': 'defmodule Lib.MixProject do end',
        'lib/lib.ex': 'defmodule Lib do end',
        'test/test_helper.exs': 'ExUnit.start()',
      }),
    ),
    { commands: [], environment: [] },
  );
});

test('standalone Elixir repository stops in init with notRun reason', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'mix.exs': 'defmodule App.MixProject do end',
    'test/app_test.exs': 'defmodule AppTest do use ExUnit.Case end',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /mix\.exs.*junit_formatter/u);
  assert.match(answer.message, /mix deps\.get.*mix\.lock.*temrax init/u);
  assert.doesNotMatch(answer.message, /\.\.$/u);
  assert.doesNotMatch(answer.message, /but no test|Add a test/u);
  assert.equal(answer.message.match(/--test-command\b/gu)?.length, 1);
});

test('mixed repository: Node root beside an Elixir subfolder configures Node and names Elixir in notRun', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'node --test "test/**/*.test.js"' },
    }),
    'test/index.test.js': 'import test from "node:test"; test("ok", () => {});',
    'realtime/mix.exs': 'defmodule Realtime.MixProject do end',
    'realtime/test/realtime_test.exs': 'defmodule RealtimeTest do use ExUnit.Case end',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.passed);
  const answer = JSON.parse(lines.at(-1)!) as {
    stack?: string;
    notRun?: { technology: string; folder: string; file: string; reason: string }[];
  };
  assert.equal(answer.stack, 'node');
  assert.deepEqual(
    answer.notRun?.map(({ technology, folder: dir, file }) => ({ technology, folder: dir, file })),
    [{ technology: 'Elixir', folder: 'realtime', file: 'realtime/mix.exs' }],
  );
  assert.match(answer.notRun![0]!.reason, /junit_formatter/u);
});
