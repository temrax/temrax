import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';
import { commands } from '../src/presets/rust.ts';

const profile = '[profile.ci.junit]\npath = "junit.xml"\n';
const pkg = (name: string) => `[package]\nname = "${name}"\nversion = "0.1.0"\n`;
const setup = (files: Readonly<Record<string, string>>) =>
  commands({ paths: Object.keys(files).sort(), read: (name) => files[name] ?? null });
const files = {
  'Cargo.toml': pkg('shop'),
  'src/lib.rs': '#[test] fn total() {}',
  'Cargo.lock': '',
  '.config/nextest.toml': profile,
};

test('a Rust package requires a configured JUnit profile and a lockfile', () => {
  const answer = setup(files);
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(answer.commands, [
    {
      name: 'rust-1',
      tool: 'cargo',
      args: [
        'nextest',
        'run',
        '--frozen',
        '--profile',
        'ci',
        '--no-fail-fast',
        '--no-tests',
        'fail',
        '--ignore-default-filter',
        '--package',
        'shop',
      ],
      format: 'junit-xml',
      reports: [{ files: 'target/nextest/ci/junit.xml' }],
    },
  ]);
  assert.deepEqual(answer.environment, [
    'CARGO_HOME',
    'RUSTUP_HOME',
    'APPDATA',
    'INCLUDE',
    'LIB',
    'LIBPATH',
  ]);
  assert.match(
    String(
      setup({
        'Cargo.toml': pkg('shop'),
        'src/lib.rs': files['src/lib.rs'],
        '.config/nextest.toml': profile,
      }),
    ),
    /Cargo.lock/u,
  );
  assert.match(
    String(setup({ 'Cargo.toml': pkg('shop'), 'src/lib.rs': files['src/lib.rs'] })),
    /cargo-nextest/u,
  );
  for (const text of [
    profile.replace('ci', 'dev'),
    profile.replace('junit.xml', 'other.xml'),
    'text = """\n' + profile + '"""',
  ])
    assert.match(String(setup({ ...files, '.config/nextest.toml': text })), /nextest.toml/u);
});

const workspace = {
  ...files,
  'Cargo.toml': '[workspace]\nmembers = ["orders", "tax"]\ndefault-members = ["orders"]',
  'orders/Cargo.toml': pkg('orders'),
  'orders/src/lib.rs': 'mod tests { #[tokio::test] async fn adds() {} }',
  'tax/tests/rate.rs': '#[test]\nfn rate() {}',
  'tax/Cargo.toml': "[package]\nname = 'tax-rate' # crate name",
  'vendor/copied/Cargo.toml': pkg('copy'),
};

test('each package needs its own result even if the workspace selects a smaller default set', () => {
  for (const [root, expected] of [
    ['', ['orders', 'tax-rate']],
    [pkg('shop'), ['shop', 'orders', 'tax-rate']],
  ] as const) {
    const answer = setup({ ...workspace, 'Cargo.toml': root + workspace['Cargo.toml'] });
    if (typeof answer === 'string') assert.fail(answer);
    assert.deepEqual(
      answer.commands.map((command) => command.args?.at(-1)),
      expected,
    );
    assert.equal(new Set(answer.commands.map((command) => command.name)).size, expected.length);
  }
});

test('setup names ambiguous workspaces and refuses to guess a package name', () => {
  for (const manifest of ['[package]', pkg('orders'), '[workspace]\n' + pkg('inner')])
    assert.match(String(setup({ ...workspace, 'tax/Cargo.toml': manifest })), /tax\/Cargo.toml/u);
  for (const members of ['members = ["../outside"]', 'exclude = ["tax"]'])
    assert.match(
      String(setup({ ...workspace, 'Cargo.toml': '[workspace]\n' + members })),
      /workspace/u,
    );
  assert.match(String(setup({ ...files, 'tools/Cargo.toml': pkg('other') })), /tools\/Cargo.toml/u);
});

async function init(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, files);
  const exit = await run(['init', '--repository', repository], host);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  return {
    ...JSON.parse(readFileSync(join(repository, 'temrax.config.json'), 'utf8')),
    answer: JSON.parse(lines.at(-1)!),
  };
}

test('a crate without a test is named while other packages keep their commands', async (t) => {
  const config = await init(t, {
    ...workspace,
    'orders/src/lib.rs': '/// #[test]\npub struct Unit;',
    'orders/target/generated.rs': '#[test] fn stale() {}',
  });
  assert.deepEqual(config.answer.notCovered, [{ technology: 'Rust', folder: 'orders' }]);
  assert.equal(config.evidence.stack.commands.length, 1);
  assert.equal(config.evidence.stack.commands[0].args.at(-1), 'tax-rate');
  assert.deepEqual(setup({ 'Cargo.toml': pkg('model'), 'src/lib.rs': 'pub struct Model;' }), {
    commands: [],
    environment: [],
    withoutTests: ['.'],
  });
});

test('init keeps the report path relative to a workspace nested in the checkout', async (t) => {
  const config = await init(
    t,
    Object.fromEntries(Object.entries(workspace).map(([path, text]) => ['server/' + path, text])),
  );
  const expected = setup(workspace);
  if (typeof expected === 'string') assert.fail(expected);
  assert.deepEqual(
    config.evidence.stack.commands,
    expected.commands.map((entry) => ({ ...entry, cwd: 'server' })),
  );
});

test('a lockfile and a vendored crate leave a Node project alone', async (t) => {
  const config = await init(t, {
    'package.json': '{}',
    'Cargo.lock': '',
    'vendor/example/Cargo.toml': pkg('vendored'),
  });
  assert.equal(config.schemaVersion, 7);
  assert.equal(config.evidence.stack, undefined);
});
