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

test('standard and umbrella Elixir projects with tests refuse honestly with a ready line to copy', () => {
  const standard = commands(
    project({
      'mix.exs': 'defmodule App.MixProject do end',
      'test/app_test.exs': 'defmodule AppTest do use ExUnit.Case end',
    }),
  );
  assert.equal(typeof standard, 'string');
  assert.match(
    standard as string,
    /ExUnit.*junit_formatter.*temrax init --test-command 'mix test' --test-reports '_build\/test\/\*\*\/test-junit-report\.xml' --test-environment MIX_HOME --test-environment HEX_HOME/u,
  );

  const umbrella = commands(
    project({
      'mix.exs': 'defmodule Umbrella.MixProject do end',
      'apps/billing/mix.exs': 'defmodule Billing.MixProject do end',
      'apps/billing/test/billing_test.exs': 'defmodule BillingTest do use ExUnit.Case end',
    }),
  );
  assert.equal(typeof umbrella, 'string');
  assert.match(umbrella as string, /junit_formatter/u);
});

test('Elixir project without *_test.exs returns no commands so mixed repositories stay unblocked', () => {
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

test('mixed repository: green Node root plus Elixir project with tests refuses instead of silent skip', async (t) => {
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
    'backend/mix.exs': 'defmodule Backend.MixProject do end',
    'backend/test/backend_test.exs': 'defmodule BackendTest do use ExUnit.Case end',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /Elixir.*backend.*junit_formatter/u);
});
