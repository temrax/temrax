import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { commands, nextestNote } from '../src/presets/rust.ts';
import { hasActiveNightlyFeature } from '../src/presets/rust-tests.ts';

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

test('a tracked lockfile selects frozen mode and an existing profile must supply JUnit', () => {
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
  for (const text of [
    profile.replace('ci', 'dev'),
    profile.replace('junit.xml', '../other.xml'),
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

test('multiline strings can neither invent tables nor hide the next declaration', () => {
  for (const quote of ['"""', "'''"]) {
    const description =
      'description = ' + quote + '\n[workspace]\n[package]\nname = "wrong"\n' + quote;
    const answer = setup({
      ...files,
      'Cargo.toml': '[package]\n# ' + quote + '\n' + description + '\nname = "shop"\n',
    });
    if (typeof answer === 'string') assert.fail(answer);
    assert.equal(answer.commands.length, 1);
    assert.ok(!answer.commands[0]!.args!.includes('--package'));
    for (const text of [description, pkg('shop') + 'description = ' + quote + 'unfinished'])
      assert.match(String(setup({ ...files, 'Cargo.toml': text })), /Cargo\.toml/u);
    const fake = 'description = ' + quote + '\n' + profile + quote;
    assert.match(String(setup({ ...files, '.config/nextest.toml': fake })), /nextest.toml/u);
  }
});

test('manifests outside the root crate or workspace are named in notCovered without refusal', async (t) => {
  // Real-world serde-rs/json v1.0.157 shape: single root crate with standalone fuzz/Cargo.toml.
  const serdeJson: Files = {
    'Cargo.toml': pkg('serde_json'),
    'src/lib.rs': '/// ```rust\n/// let x = 1;\n/// ```\npub fn parse() {}\n',
    'tests/test.rs': '#[test] fn parses() {}',
    'fuzz/Cargo.toml': pkg('serde_json-fuzz') + '[package.metadata]\ncargo-fuzz = true\n',
    'fuzz/fuzz_targets/from_slice.rs': 'fn main() {}',
  };
  const serdeAnswer = setup(serdeJson);
  if (typeof serdeAnswer === 'string') assert.fail(serdeAnswer);
  assert.equal(serdeAnswer.commands.length, 1);
  assert.ok(!serdeAnswer.commands[0]!.args!.includes('--package'));
  assert.ok(!serdeAnswer.commands[0]!.args!.includes('--workspace'));
  assert.deepEqual(serdeAnswer.withoutTests, ['fuzz']);
  assert.equal(serdeAnswer.notRun?.length, 1);

  const serdeInit = await init(t, serdeJson);
  assert.deepEqual(serdeInit.answer.notCovered, [{ technology: 'Rust', folder: 'fuzz' }]);

  // Any manifest beside a single root crate or outside [workspace].members gets notCovered.
  const besideRoot = setup({
    ...files,
    'tools/Cargo.toml': pkg('other'),
    'tools/src/lib.rs': '#[test] fn helper() {}',
    'tools/sub/Cargo.toml': pkg('nested-helper'),
  });
  if (typeof besideRoot === 'string') assert.fail(besideRoot);
  assert.equal(besideRoot.commands.length, 1);
  assert.ok(!besideRoot.commands[0]!.args!.includes('--package'));
  assert.deepEqual(besideRoot.withoutTests, []);
  assert.deepEqual(besideRoot.notRun, [
    {
      folder: 'tools',
      file: 'Cargo.toml',
      reason: 'declares no workspace that holds this project',
    },
  ]);

  const outsideWorkspace = setup({
    ...workspace,
    'tax/fuzz/Cargo.toml': pkg('fuzz') + '[package.metadata]\ncargo-fuzz = true\n[workspace]\n',
    'tax/fuzz/src/lib.rs': '#[test] fn check() {}',
    'xtask/Cargo.toml': pkg('xtask'),
  });
  if (typeof outsideWorkspace === 'string') assert.fail(outsideWorkspace);
  assert.deepEqual(
    outsideWorkspace.commands.map((c) => c.args?.slice(-2)),
    [
      ['--manifest-path', 'orders/Cargo.toml'],
      ['--manifest-path', 'tax/Cargo.toml'],
    ],
  );
  assert.deepEqual(outsideWorkspace.withoutTests, ['xtask']);
  assert.deepEqual(outsideWorkspace.notRun, [
    {
      folder: 'tax/fuzz',
      file: 'Cargo.toml',
      reason: 'does not name the folder among the members of its workspace',
    },
  ]);

  // A refusal only when the root itself has no package (and no workspace members).
  assert.match(
    String(setup({ 'Cargo.toml': '# no package here\n', 'tools/Cargo.toml': pkg('other') })),
    /Cargo\.toml/u,
  );
  assert.match(
    String(
      setup({
        'Cargo.toml': '[workspace]\nmembers = ["missing"]\n',
        'tools/Cargo.toml': pkg('other'),
      }),
    ),
    /Cargo\.toml/u,
  );
});

const underExclude = 'lists the folder under exclude in its workspace';

test('exclude leaves folders out by name and the members keep their commands', () => {
  const crate = (folder: string, source: string) => ({
    [`${folder}/Cargo.toml`]: pkg(folder.replaceAll('/', '-')),
    [`${folder}/src/lib.rs`]: source,
  });
  const tested = '#[test] fn works() {}';
  const packages = {
    ...crate('crates/tax', tested),
    ...crate('crates/orders', tested),
    ...crate('crates/orders/fuzz', 'pub fn fuzz() {}'),
  };
  const answerOf = (lists: string) => {
    const answer = setup({ ...packages, 'Cargo.toml': `[workspace]\n${lists}\n` });
    if (typeof answer === 'string') assert.fail(answer);
    const commands = answer.commands.map(({ args }) => args!.at(-1));
    return { commands, withoutTests: answer.withoutTests, notRun: answer.notRun };
  };
  const both = ['crates/orders/Cargo.toml', 'crates/tax/Cargo.toml'];

  // Git may not even hold the excluded folder.
  assert.deepEqual(answerOf('members = ["crates/*"]\nexclude = ["vdi/host"]'), {
    commands: both,
    withoutTests: ['crates/orders/fuzz'],
    notRun: undefined,
  });
  // The list counts before a member with a wildcard, and for the folders below its entries.
  for (const exclude of ['["crates/tax"]', '[\n  # slow\n  "./crates/tax/",\n]'])
    assert.deepEqual(answerOf(`members = ["crates/*"]\nexclude = ${exclude}`), {
      commands: ['crates/orders/Cargo.toml'],
      withoutTests: ['crates/orders/fuzz'],
      notRun: [{ folder: 'crates/tax', file: 'Cargo.toml', reason: underExclude }],
    });
  // Cargo keeps a member that the workspace names itself.
  assert.deepEqual(
    answerOf('members = ["crates/orders", "crates/tax"]\nexclude = ["crates"]').commands,
    both,
  );
  assert.match(
    String(
      setup({ ...packages, 'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\nexclude = 1' }),
    ),
    /Cannot read which folders the workspace/u,
  );
});

test('a member below a project outside the workspace keeps its command', () => {
  const answer = setup({
    'Cargo.toml': '[workspace]\nmembers = ["tools/pack"]',
    'tools/Cargo.toml': pkg('tools'),
    'tools/pack/Cargo.toml': pkg('pack'),
    'tools/pack/src/lib.rs': '#[test] fn packs() {}',
  });
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(
    answer.commands.map(({ args }) => args!.slice(-2)),
    [['--manifest-path', 'tools/pack/Cargo.toml']],
  );
  assert.deepEqual(answer.withoutTests, ['tools']);
  assert.equal(answer.notRun, undefined);
});

test('a member without a tracked manifest is named, as for a submodule', () => {
  const answer = setup({
    ...workspace,
    'Cargo.toml': '[workspace]\nmembers = ["orders", "tax", "libs/shared", "none/*"]',
  });
  if (typeof answer === 'string') assert.fail(answer);
  assert.equal(answer.commands.length, 2);
  assert.deepEqual(
    answer.notRun?.map(({ folder, reason }) => [folder, reason]),
    [['libs/shared', 'names it as a member, but Git tracks no Cargo.toml there (a submodule?)']],
  );
});

test('a workspace that leaves out most tests is refused with their places', () => {
  const answerFor = (left: number) => {
    const outside = Array.from({ length: left }, (_, index) => [
      [`compiler/part${index}/Cargo.toml`, pkg(`part${index}`)],
      [`compiler/part${index}/src/lib.rs`, '#[test] fn works() {}'],
    ]).flat();
    return setup({ ...workspace, ...Object.fromEntries(outside) });
  };
  const even = answerFor(2);
  if (typeof even === 'string') assert.fail(even);
  assert.equal(even.commands.length, 2);
  assert.equal(even.notRun?.length, 2);
  assert.match(
    String(answerFor(7)),
    /^Most Rust tests are .* compiler\/part0, .*compiler\/part4 and 2 more\. .*script of your own/u,
  );
});

test('a committed nextest configuration is used as it is or gets the two lines it needs', () => {
  const ci = '[profile.ci]\nfail-fast = false\n';
  const fallback = '[profile.default.junit]\npath = "junit.xml"\n';
  for (const [text, name, report] of [
    [profile.replace('junit.xml', 'other.xml'), 'ci', 'target/nextest/ci/other.xml'],
    // Every profile inherits the report of the default one.
    [fallback, 'default', 'target/nextest/default/junit.xml'],
    [fallback + ci, 'ci', 'target/nextest/ci/junit.xml'],
    [`[store]\ndir = "out/nextest"\n${profile}`, 'ci', 'out/nextest/ci/junit.xml'],
  ] as const) {
    const answer = setup({ ...files, '.config/nextest.toml': text });
    if (typeof answer === 'string') assert.fail(answer);
    const [command] = answer.commands;
    assert.equal(command!.args![command!.args!.indexOf('--profile') + 1], name);
    assert.deepEqual(command!.reports, [{ files: report }]);
  }
  for (const text of [
    ci,
    '[profile.default]\nretries = 1\n',
    `${ci}inherits = "slow"\n${fallback}`,
  ]) {
    const refusal = String(setup({ ...files, '.config/nextest.toml': text }));
    assert.match(refusal, /does not change a file you committed/u);
    const [, header, path] = /at its end: (\[.*\]) and below it (path = '.*')\. Commit/u.exec(
      refusal,
    )!;
    const answer = setup({ ...files, '.config/nextest.toml': `${text}${header}\n${path}\n` });
    if (typeof answer === 'string') assert.fail(answer);
    assert.deepEqual(answer.commands[0]!.reports, [{ files: 'target/nextest/ci/junit.xml' }]);
  }
  const wrongPath = setup({ ...files, '.config/nextest.toml': '[profile.ci.junit]\npath = "/x"' });
  assert.match(String(wrongPath), /Write path = 'junit\.xml' below its line/u);
});

test('a manifest for a nightly Cargo needs a tracked toolchain file', () => {
  const nightly = { ...files, 'Cargo.toml': `cargo-features = ["panic-abort"]\n${pkg('shop')}` };
  assert.match(String(setup(nightly)), /only a nightly Cargo reads.*rust-toolchain\.toml/u);
  const advice = String(setup(nightly));
  assert.match(advice, /For the Rust preset, install cargo-nextest.*cargo fetch --locked/u);
  const [header, channel] = [...advice.matchAll(/`([^`]+)`/gu)].map((part) => part[1]);
  assert.deepEqual([header, channel], ['[toolchain]', "channel = 'nightly'"]);
  assert.equal(
    typeof setup({ ...nightly, 'rust-toolchain.toml': `${header}\n${channel}\n` }),
    'object',
  );
  for (const name of ['rust-toolchain.toml', 'rust-toolchain'])
    assert.equal(typeof setup({ ...nightly, [name]: 'nightly' }), 'object');
  // Without a test there is nothing to start.
  assert.equal(typeof setup({ ...nightly, 'src/lib.rs': '' }), 'object');
});

test('the JUnit refusal prepares the dependency cache for the selected Cargo mode', () => {
  const project = { 'Cargo.toml': pkg('shop'), 'src/lib.rs': files['src/lib.rs'] };
  for (const locked of [true, false]) {
    const answer = setup({
      ...project,
      ...(locked ? { 'Cargo.lock': '' } : {}),
      '.config/nextest.toml': '[profile.ci]\n',
    });
    assert.equal(typeof answer, 'string');
    assert.match(String(answer), /cargo-nextest/u);
    assert.ok(String(answer).includes(locked ? '`cargo fetch --locked`' : '`cargo fetch`'));
  }
});

test('no printed Rust line holds a placeholder', () => {
  const refusals = [
    setup({ ...files, 'Cargo.toml': '' }),
    setup({ ...workspace, 'Cargo.toml': '[workspace]\nmembers = ["../outside"]' }),
    setup({ ...workspace, 'tax/Cargo.toml': '[package]' }),
  ].map(String);
  for (const refusal of refusals) {
    const line = /(?<=`)temrax init [^`]+(?=`)/u.exec(refusal)![0];
    assert.match(line, /--test-command "[^"]+" --test-reports "[^"]+"/u);
    assert.deepEqual(commandWords(line), [
      ...['temrax', 'init', '--test-command', 'cargo nextest run --profile ci --workspace'],
      ...['--test-reports', 'target/nextest/ci/junit.xml'],
    ]);
  }
  const answer = setup(files);
  if (typeof answer === 'string') assert.fail(answer);
  for (const text of [...refusals, nextestNote(answer.commands)!])
    assert.doesNotMatch(text, /example/u);
});

test('each package needs its own result even if the workspace selects a smaller default set', () => {
  const virtualAnswer = setup({ ...workspace, 'Cargo.toml': workspace['Cargo.toml'] });
  if (typeof virtualAnswer === 'string') assert.fail(virtualAnswer);
  assert.deepEqual(
    virtualAnswer.commands.map((command) => command.args?.slice(-2)),
    [
      ['--manifest-path', 'orders/Cargo.toml'],
      ['--manifest-path', 'tax/Cargo.toml'],
    ],
  );
  assert.equal(new Set(virtualAnswer.commands.map((command) => command.name)).size, 2);

  // A root package beside non-root default-members avoids both default-members hijacking
  // and `-p <name>` ambiguity against crates.io namesakes.
  const rootWithDefaults = setup({
    ...workspace,
    'Cargo.toml': pkg('shop') + workspace['Cargo.toml'],
  });
  if (typeof rootWithDefaults === 'string') assert.fail(rootWithDefaults);
  assert.deepEqual(
    rootWithDefaults.commands.map((command) => command.args?.slice(9)),
    [
      ['--workspace', '-E', 'package(=shop)'],
      ['--manifest-path', 'orders/Cargo.toml'],
      ['--manifest-path', 'tax/Cargo.toml'],
    ],
  );
  assert.equal(new Set(rootWithDefaults.commands.map((command) => command.name)).size, 3);
});

test('default members that hold most tests leave the others out by name, a small set does not', () => {
  const crates = (...names: readonly string[]) =>
    Object.fromEntries(
      names.flatMap((name) => [
        [`${name}/Cargo.toml`, pkg(name.replace('/', '-'))],
        [`${name}/src/lib.rs`, '#[test] fn works() {}'],
      ]),
    );
  const answerOf = (defaults: string) => {
    const manifest = `[workspace]\nmembers = ["crates/*", "integration"]\ndefault-members = ${defaults}\n`;
    return setup({
      ...crates('crates/tax', 'crates/orders', 'integration'),
      'Cargo.toml': manifest,
    });
  };
  // A comment in the manifest of such a project says why the tests need a build of their own.
  for (const defaults of [
    '["crates/*"]',
    '[\n  "crates/tax",\n  # built elsewhere\n  "crates/orders",\n]',
  ]) {
    const answer = answerOf(defaults);
    if (typeof answer === 'string') assert.fail(answer);
    assert.deepEqual(
      answer.commands.map(({ args }) => args!.slice(-2)),
      ['crates/orders/Cargo.toml', 'crates/tax/Cargo.toml'].map((file) => [
        '--manifest-path',
        file,
      ]),
    );
    assert.deepEqual(answer.withoutTests, []);
    assert.deepEqual(answer.notRun, [
      {
        folder: 'integration',
        file: 'Cargo.toml',
        reason: 'leaves the folder out of default-members in its workspace',
      },
    ]);
  }
  const small = answerOf('["crates/tax"]');
  if (typeof small === 'string') assert.fail(small);
  assert.equal(small.commands.length, 3);
  assert.equal(small.notRun, undefined);
  assert.match(String(answerOf('members')), /Cannot read which folders/u);
});

const waits = (features: string, options = features.replaceAll(' ', '')) =>
  `has tests that wait for features which are off by default: ${features} (--features ${options} turns them on)`;
const onlyIgnored = 'has only tests marked #[ignore] (--run-ignored all runs them)';

test('feature names from the code stay in prose if a shell or Cargo would change the argument', () => {
  const note = (name: string) => {
    const answer = setup({
      ...files,
      'src/lib.rs': `#[test]\nfn total() {}\n#[test]\n#[cfg(feature = "${name}")]\nfn other() {}\n`,
    });
    if (typeof answer === 'string') assert.fail(answer);
    return answer.notRun![0]!.reason;
  };
  for (const name of ['-help', 'x$y', 'x%y', 'x,y', 'x y', 'x;y']) {
    assert.ok(note(name).includes(name));
    assert.doesNotMatch(note(name), /--features/u);
  }
  assert.match(note('café'), /--features "café"/u);
});

test('tests that wait for a feature are named and get no command of their own', () => {
  const manifest =
    pkg('sheets') +
    '[features]\ndefault = ["std"]\nstd = ["zip-64"]\nzip-64 = []\npicture = []\nchrono = ["dep:chrono"]\n';
  const runs = '#[test]\nfn reads() {}\n';
  const picture = '#[test]\n#[cfg(feature = "picture")]\nfn picture() {}\n';
  const rows: readonly (readonly [string, Record<string, string>, boolean, readonly string[]])[] = [
    ['beside a test that runs', { 'tests/a.rs': runs + picture }, true, [waits('picture')]],
    [
      'before the test attribute',
      { 'tests/a.rs': `${runs}#[cfg(feature = "picture")]\n// why\n${runs}` },
      true,
      [waits('picture')],
    ],
    ['alone', { 'tests/a.rs': picture }, false, [waits('picture')]],
    [
      'in a whole file',
      {
        'src/lib.rs': runs,
        'tests/a.rs': `//! Dates\n#![cfg(all(unix, feature = "chrono"))]\n${runs}`,
      },
      true,
      [waits('chrono')],
    ],
    [
      'in a module of the file',
      {
        'src/lib.rs': `#[cfg(all(test, feature = "chrono"))]\nmod tests {\n    #[test]\n    fn a() {}\n}\n${runs}`,
      },
      true,
      [waits('chrono')],
    ],
    [
      'in a module file',
      {
        'src/lib.rs': `${runs}#[cfg(feature = "picture")]\npub(crate) mod image;\n`,
        'src/image/mod.rs': 'mod png;',
        'src/image/png.rs': runs,
      },
      true,
      [waits('picture')],
    ],
    [
      'for both',
      { 'src/lib.rs': runs + picture + picture.replaceAll('picture', 'chrono') },
      true,
      [waits('chrono, picture', '"chrono,picture"')],
    ],
    [
      'on by default',
      { 'tests/a.rs': runs.replace('fn', '#[cfg(feature = "zip-64")]\nfn') },
      true,
      [],
    ],
    [
      'also without the feature',
      {
        'src/lib.rs': `#[cfg(any(test, feature = "picture"))]\nmod tests {\n    #[test]\n    fn a() {}\n}\n`,
      },
      true,
      [],
    ],
    [
      'only without the feature',
      { 'src/lib.rs': `#[cfg(not(feature = "picture"))]\n${runs}` },
      true,
      [],
    ],
    [
      'on a platform',
      { 'src/lib.rs': `#[cfg(any(windows, feature = "picture"))]\n${runs}` },
      true,
      [],
    ],
    [
      'no test',
      {
        'src/lib.rs': `#[cfg(feature = "picture")]\npub mod image;\n${runs}`,
        'src/image.rs': 'pub fn a() {}',
      },
      true,
      [],
    ],
  ];
  for (const [label, sources, hasCommand, reasons] of rows) {
    const answer = setup({ 'Cargo.toml': manifest, ...sources });
    if (typeof answer === 'string') assert.fail(`${label}: ${answer}`);
    assert.equal(answer.commands.length, hasCommand ? 1 : 0, label);
    assert.deepEqual(answer.notRun?.map(({ reason }) => reason) ?? [], reasons, label);
    assert.deepEqual(answer.withoutTests, [], label);
  }
  // The manifest itself can ask for a feature before it builds a test file.
  const required = '[[test]]\nname = "images"\nrequired-features = ["picture", "std"]\n';
  const answer = setup({
    'Cargo.toml': manifest + required,
    'tests/images.rs': runs,
    'src/lib.rs': runs,
  });
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(answer.notRun, [{ folder: '.', file: 'Cargo.toml', reason: waits('picture') }]);
});

test('a workspace names the feature with its package, unless another member turns it on', () => {
  const lib = '#[test]\nfn a() {}\n#[test]\n#[cfg(feature = "json")]\nfn b() {}\n';
  const answerOf = (dependency: string) => {
    const answer = setup({
      ...workspace,
      'orders/Cargo.toml': pkg('orders') + '[features]\njson = []\n',
      'orders/src/lib.rs': lib,
      'tax/Cargo.toml': pkg('tax') + dependency,
    });
    if (typeof answer === 'string') assert.fail(answer);
    return answer.notRun;
  };
  assert.deepEqual(answerOf(''), [
    { folder: 'orders', file: 'orders/Cargo.toml', reason: waits('json', 'orders/json') },
  ]);
  for (const dependency of [
    'orders = { path = "../orders", features = ["json"] }',
    'renamed = { package = "orders", path = "../orders", features = ["json"] }',
  ])
    assert.equal(answerOf(`[dev-dependencies]\n${dependency}\n`), undefined);
});

test('a package whose tests are all ignored gets no command that finds nothing', () => {
  const ignored =
    '#[test]\n#[ignore = "needs a server"]\nfn asks() {}\n#[ignore]\n#[tokio::test]\nasync fn asks_again() {}\n';
  const alone = setup({ ...files, 'src/lib.rs': ignored });
  assert.deepEqual(alone, {
    commands: [],
    environment: [],
    withoutTests: [],
    notRun: [{ folder: '.', file: 'src/lib.rs', reason: onlyIgnored }],
  });
  const beside = setup({ ...workspace, 'orders/src/lib.rs': ignored });
  if (typeof beside === 'string') assert.fail(beside);
  assert.deepEqual(
    beside.commands.map(({ args }) => args!.slice(-2)),
    [['--manifest-path', 'tax/Cargo.toml']],
  );
  // A file that cannot be read may hold a test that runs.
  const unread = { ...files, 'src/lib.rs': ignored };
  const unsure = commands({
    paths: [...Object.keys(unread), 'src/unread.rs'].sort(),
    read: (name) => (unread as Files)[name] ?? null,
  });
  assert.ok(typeof unsure !== 'string' && unsure.commands.length === 1);
  // Beside files with other tests the file is named, and the command stays.
  const server = { ...files, 'src/server.rs': ignored };
  const more =
    'has only tests marked #[ignore], as in 1 more of its files (--run-ignored all runs them)';
  for (const [sources, reason] of [
    [server, onlyIgnored],
    [{ ...server, 'tests/server.rs': ignored }, more],
  ] as const) {
    const answer = setup(sources);
    if (typeof answer === 'string') assert.fail(answer);
    assert.equal(answer.commands.length, 1);
    assert.deepEqual(answer.notRun, [{ folder: '.', file: 'src/server.rs', reason }]);
  }
  // One ignored test beside others in its file is the decision of the project.
  for (const other of [
    '#[test] fn a() {}',
    '#[test]\n#[cfg_attr(miri, ignore)]\nfn a() {}',
    'checks! { #[test] fn a() {} }',
  ]) {
    const answer = setup({ ...files, 'src/lib.rs': ignored + other });
    if (typeof answer === 'string') assert.fail(answer);
    assert.equal(answer.commands.length, 1, other);
    assert.equal(answer.notRun, undefined, other);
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

test('setup supplies one missing profile per workspace without a tracked lockfile', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, {
    'service/Cargo.toml': workspace['Cargo.toml'],
    'service/orders/Cargo.toml': pkg('orders'),
    'service/orders/src/lib.rs': '#[test] fn orders() {}',
    'service/tax/Cargo.toml': pkg('tax'),
    'service/tax/src/lib.rs': '#[test] fn tax() {}',
  });
  const args = ['init', '--repository', repository];
  assert.equal(await run(args, host), EXIT.passed);
  const first = JSON.parse(lines.at(-1)!);
  const name = 'service/.config/nextest.toml';
  assert.deepEqual(
    first.changed.filter((path: string) => path.endsWith('nextest.toml')),
    [name],
  );
  assert.equal(readFileSync(join(repository, name), 'utf8'), profile);
  assert.equal(first.commands.length, 2);
  for (const entry of first.commands) {
    assert.ok(entry.args.includes('--offline'));
    assert.ok(!entry.args.includes('--frozen'));
  }
  assert.equal(await run(args, host), EXIT.passed);
  assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);
});

test('an untracked nextest configuration stops setup before any write', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, {
    'Cargo.toml': pkg('shop'),
    'src/lib.rs': files['src/lib.rs'],
  });
  const file = join(repository, '.config', 'nextest.toml');
  mkdirSync(join(repository, '.config'));
  writeFileSync(file, '# local settings\n');
  assert.equal(await run(['init', '--repository', repository], host), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /nextest\.toml/u);
  assert.equal(readFileSync(file, 'utf8'), '# local settings\n');
  assert.ok(!existsSync(join(repository, 'temrax.config.json')));
});

test('a crate without a test is named while other packages keep their commands', async (t) => {
  const config = await init(t, {
    ...workspace,
    'orders/src/lib.rs': '/// #[test]\npub struct Unit;',
    'orders/target/generated.rs': '#[test] fn stale() {}',
  });
  assert.deepEqual(config.answer.notCovered, [{ technology: 'Rust', folder: 'orders' }]);
  assert.equal(config.evidence.stack.commands.length, 1);
  assert.deepEqual(config.evidence.stack.commands[0].args.slice(-2), [
    '--manifest-path',
    'tax/Cargo.toml',
  ]);
  assert.deepEqual(setup({ 'Cargo.toml': pkg('model'), 'src/lib.rs': 'pub struct Model;' }), {
    commands: [],
    environment: [],
    withoutTests: ['.'],
  });
});

test('workspace commands isolate each package with --manifest-path even beside many untested members', () => {
  const mixed = setup({
    ...workspace,
    'orders/src/lib.rs': 'pub struct NoTests;',
    'fuzz/Cargo.toml': pkg('fuzz-target'),
    'fuzz/src/lib.rs': 'pub fn fuzz() {}',
  });
  if (typeof mixed === 'string') assert.fail(mixed);
  assert.deepEqual(mixed.withoutTests, ['fuzz', 'orders']);
  assert.deepEqual(mixed.commands[0]!.args?.slice(-2), ['--manifest-path', 'tax/Cargo.toml']);
  assert.ok(!mixed.commands[0]!.args?.includes('--workspace'));
  assert.ok(!mixed.commands[0]!.args?.includes('-p'));

  // Even beside 27 untested workspace members, each command stays short with `--manifest-path`.
  const many: Record<string, string> = {
    'Cargo.toml': '[workspace]\nmembers = ["tested-a", "tested-b", "untested-*"]\n',
    'tested-a/Cargo.toml': pkg('tested-a'),
    'tested-a/src/lib.rs': '#[test] fn a() {}',
    'tested-b/Cargo.toml': pkg('tested-b'),
    'tested-b/src/lib.rs': '#[test] fn b() {}',
  };
  for (let i = 0; i < 27; i++) {
    many[`untested-${i}/Cargo.toml`] = pkg(`untested-${i}`);
    many[`untested-${i}/src/lib.rs`] = 'pub fn x() {}';
  }
  const isolated = setup(many);
  if (typeof isolated === 'string') assert.fail(isolated);
  assert.equal(isolated.commands.length, 2);
  assert.ok((isolated.commands[0]!.args?.length ?? 0) <= 16);
  assert.deepEqual(
    isolated.commands.map((command) => command.args?.slice(-2)),
    [
      ['--manifest-path', 'tested-a/Cargo.toml'],
      ['--manifest-path', 'tested-b/Cargo.toml'],
    ],
  );
});

test('V1.159: Rust isolates workspace members with --manifest-path, skips nightly-only #![feature] members into notRun, and refuses all-nightly crates', () => {
  // rayon-rs/rayon shape: root crate + rayon-core pass on stable, rayon-demo uses #![cfg_attr(test, feature(test))].
  const rayonLike = setup({
    'Cargo.toml': `${pkg('rayon')}[workspace]\nmembers = ["rayon-demo", "rayon-core"]\n`,
    'src/lib.rs': '#[test] fn join_works() {}',
    'rayon-core/Cargo.toml': pkg('rayon-core'),
    'rayon-core/src/lib.rs': '#[test] fn pool_works() {}',
    'rayon-demo/Cargo.toml': pkg('rayon-demo'),
    'rayon-demo/src/main.rs':
      '#![cfg_attr(test, feature(test))]\n#[cfg(test)]\nextern crate test;\n#[test] fn bench_smoke() {}\n',
  });
  if (typeof rayonLike === 'string') assert.fail(rayonLike);
  assert.deepEqual(
    rayonLike.commands.map((command) => command.args?.slice(-2)),
    [
      ['--manifest-path', 'Cargo.toml'],
      ['--manifest-path', 'rayon-core/Cargo.toml'],
    ],
  );
  assert.ok(rayonLike.commands.every((command) => !command.args?.includes('--workspace')));
  assert.ok(rayonLike.commands.every((command) => !command.args?.includes('-p')));

  // Workspace with root + non-root default-members AND nightly siblings (both tested and untested) excludes all nightly crates for root.
  const rootWithNightlyAndDefaults = setup({
    'Cargo.toml': `${pkg('root-crate')}[workspace]\nmembers = ["member", "demo", "nightly-lib"]\ndefault-members = ["member"]\n`,
    'src/lib.rs': '#[test] fn root_ok() {}',
    'member/Cargo.toml': pkg('member'),
    'member/src/lib.rs': '#[test] fn member_ok() {}',
    'demo/Cargo.toml': pkg('demo'),
    'demo/src/main.rs': '#![cfg_attr(test, feature(test))]\n#[test] fn bench_smoke() {}\n',
    'nightly-lib/Cargo.toml': pkg('nightly-lib'),
    'nightly-lib/src/lib.rs': '#![feature(portable_simd)]\npub fn helper() {}\n',
  });
  if (typeof rootWithNightlyAndDefaults === 'string') assert.fail(rootWithNightlyAndDefaults);
  assert.deepEqual(
    rootWithNightlyAndDefaults.commands.map((command) => command.args?.slice(9)),
    [
      [
        '--workspace',
        '--exclude',
        'demo',
        '--exclude',
        'nightly-lib',
        '-E',
        'package(=root-crate)',
      ],
      ['--manifest-path', 'member/Cargo.toml'],
    ],
  );
  assert.deepEqual(rootWithNightlyAndDefaults.withoutTests, ['nightly-lib']);
  assert.ok(rootWithNightlyAndDefaults.commands.every((command) => !command.args?.includes('-p')));

  // A one-character default-members glob (`"?"`) matches subfolders like `x`, not literal root `.`.
  const globDefault = setup({
    'Cargo.toml': `${pkg('root-crate')}[workspace]\nmembers = ["x"]\ndefault-members = ["?"]\n`,
    'src/lib.rs': '#[test] fn root_ok() {}',
    'x/Cargo.toml': pkg('x'),
    'x/src/lib.rs': '#[test] fn x_ok() {}',
  });
  if (typeof globDefault === 'string') assert.fail(globDefault);
  assert.deepEqual(
    globDefault.commands.map((command) => command.args?.slice(9)),
    [
      ['--workspace', '-E', 'package(=root-crate)'],
      ['--manifest-path', 'x/Cargo.toml'],
    ],
  );
  for (const rootDefault of ['"."', '"./"']) {
    const literalRoot = setup({
      'Cargo.toml': `${pkg('root-crate')}[workspace]\nmembers = ["x"]\ndefault-members = [${rootDefault}]\n`,
      'src/lib.rs': '#[test] fn root_ok() {}',
      'x/Cargo.toml': pkg('x'),
      'x/src/lib.rs': '#[test] fn x_ok() {}',
    });
    if (typeof literalRoot === 'string') assert.fail(literalRoot);
    assert.deepEqual(
      literalRoot.commands.map((command) => command.args?.slice(9)),
      [
        ['--manifest-path', 'Cargo.toml'],
        ['--manifest-path', 'x/Cargo.toml'],
      ],
    );
  }

  // At 26 nightly siblings, root stays within the 64-arg cap without `-p`; at 27 it refuses rather than restoring `-p`.
  const makeManyNightly = (count: number) => {
    const entries: Record<string, string> = {
      'Cargo.toml': `${pkg('serde_json')}[workspace]\nmembers = ["extra", "n*"]\ndefault-members = ["extra"]\n`,
      'src/lib.rs': '#[test] fn root_ok() {}',
      'extra/Cargo.toml': pkg('extra'),
      'extra/src/lib.rs': '#[test] fn extra_ok() {}',
    };
    for (let i = 0; i < count; i++) {
      entries[`n${i}/Cargo.toml`] = pkg(`n${i}`);
      entries[`n${i}/src/lib.rs`] = '#![feature(portable_simd)]\n#[test] fn simd() {}\n';
    }
    return setup(entries);
  };
  const atLimit = makeManyNightly(26);
  if (typeof atLimit === 'string') assert.fail(atLimit);
  assert.equal(atLimit.commands[0]!.args!.length, 64);
  assert.ok(atLimit.commands.every((command) => !command.args?.includes('-p')));
  const overLimit = makeManyNightly(27);
  assert.equal(typeof overLimit, 'string');
  assert.match(String(overLimit), /Cargo\.toml.*argument limit.*default-members/u);
  assert.ok(rootWithNightlyAndDefaults.commands.every((command) => !command.args?.includes('-p')));
  assert.deepEqual(rayonLike.notRun, [
    {
      folder: 'rayon-demo',
      file: 'rayon-demo/src/main.rs',
      reason:
        'uses unstable Rust features that require a nightly toolchain, and no rust-toolchain.toml names one',
    },
  ]);

  // Refusal twin: a crate (or workspace) whose only tested crate requires nightly #![feature] without nightly toolchain refuses.
  const onlyNightly = setup({
    'Cargo.toml': pkg('simd-only'),
    'src/lib.rs': '#![feature(portable_simd)]\n#[test] fn lanes() {}\n',
  });
  assert.match(String(onlyNightly), /src\/lib\.rs.*nightly.*rust-toolchain\.toml/u);

  // Refusal twin: stable-pinned rust-toolchain.toml does NOT satisfy nightly #![feature],
  // even when a TOML comment mentions "nightly".
  for (const [label, toolchain] of [
    ['stable version', '[toolchain]\nchannel = "1.85.0"\n'],
    ['stable with nightly comment', '[toolchain]\nchannel = "stable" # nightly is disabled\n'],
    ['commented-out nightly channel', '[toolchain]\n# channel = "nightly"\nchannel = "stable"\n'],
  ] as const) {
    const stablePinned = setup({
      'Cargo.toml': pkg('simd-only'),
      'rust-toolchain.toml': toolchain,
      'src/lib.rs': '#![feature(portable_simd)]\n#[test] fn lanes() {}\n',
    });
    assert.match(String(stablePinned), /src\/lib\.rs.*nightly/u, label);
  }
  const legacyStableComment = setup({
    'Cargo.toml': pkg('simd-only'),
    'rust-toolchain': 'stable # nightly is disabled\n',
    'src/lib.rs': '#![feature(portable_simd)]\n#[test] fn lanes() {}\n',
  });
  assert.match(String(legacyStableComment), /src\/lib\.rs.*nightly/u);

  // Valid twin: dated nightly rust-toolchain.toml or legacy rust-toolchain allows running rayon-demo too.
  for (const [label, toolchainFiles] of [
    [
      'dated toml channel',
      { 'rust-toolchain.toml': '[toolchain]\nchannel = "nightly-2025-02-01"\n' },
    ],
    ['legacy plain nightly', { 'rust-toolchain': 'nightly-2025-02-01\n' }],
  ] as const) {
    const nightlyAllowed = setup({
      'Cargo.toml': `${pkg('rayon')}[workspace]\nmembers = ["rayon-demo", "rayon-core"]\n`,
      ...toolchainFiles,
      'src/lib.rs': '#[test] fn join_works() {}',
      'rayon-core/Cargo.toml': pkg('rayon-core'),
      'rayon-core/src/lib.rs': '#[test] fn pool_works() {}',
      'rayon-demo/Cargo.toml': pkg('rayon-demo'),
      'rayon-demo/src/main.rs': '#![cfg_attr(test, feature(test))]\n#[test] fn bench_smoke() {}\n',
    });
    if (typeof nightlyAllowed === 'string') assert.fail(`${label}: ${nightlyAllowed}`);
    assert.equal(nightlyAllowed.commands.length, 3, label);
    assert.equal(nightlyAllowed.notRun, undefined, label);
  }

  // Unreferenced .rs files (docs/example.rs, src/unreferenced.rs, tests/common/mod.rs),
  // benches/, examples/, feature-gated [[test]]/[[bin]], and non-active cfg_attr never drop a stable crate.
  const stableWithGuards = setup({
    'Cargo.toml':
      `${pkg('guarded')}[features]\nnightly = []\n` +
      '[[test]]\nname = "nightly_it"\nrequired-features = ["nightly"]\n' +
      '[[bin]]\nname = "nightly_bin"\nrequired-features = ["nightly"]\n',
    'src/lib.rs': [
      '//! Example: `#![feature(test)]`',
      '#![cfg_attr(docsrs, feature(doc_cfg))]',
      '#![cfg_attr(nightly, feature(allocator_api))]',
      '#![cfg_attr(feature = "nightly", feature(portable_simd))]',
      'pub const SAMPLE: &str = "#![feature(test)]";',
      '#[test] fn ok() {}',
    ].join('\n'),
    'docs/example.rs': '#![feature(portable_simd)]\nfn main() {}\n',
    'src/unreferenced.rs': '#![feature(portable_simd)]\npub fn unused() {}\n',
    'tests/common/mod.rs': '#![feature(portable_simd)]\npub fn helper() {}\n',
    'tests/nightly_it.rs': '#![feature(portable_simd)]\n#[test] fn simd() {}\n',
    'src/bin/nightly_bin.rs': '#![feature(portable_simd)]\nfn main() {}\n',
    'benches/perf.rs': '#![feature(test)]\nextern crate test;\n',
    'examples/demo.rs': '#![feature(test)]\nfn main() {}\n',
  });
  if (typeof stableWithGuards === 'string') assert.fail(stableWithGuards);
  assert.equal(stableWithGuards.commands.length, 1);
  assert.deepEqual(stableWithGuards.notRun, [
    {
      folder: '.',
      file: 'Cargo.toml',
      reason:
        'has tests that wait for features which are off by default: nightly (--features nightly turns them on)',
    },
  ]);

  // Explicit [lib] path and compiled integration test crate roots still detect nightly features.
  const customLibNightly = setup({
    'Cargo.toml': `${pkg('custom-lib')}[lib]\npath = "src/custom.rs"\n`,
    'src/custom.rs': '#![feature(portable_simd)]\n#[test] fn ok() {}\n',
  });
  assert.match(String(customLibNightly), /src\/custom\.rs.*nightly/u);

  const integrationNightly = setup({
    'Cargo.toml': pkg('it-nightly'),
    'src/lib.rs': '#[test] fn ok() {}\n',
    'tests/simd.rs': '#![feature(portable_simd)]\n#[test] fn simd() {}\n',
  });
  assert.match(String(integrationNightly), /tests\/simd\.rs.*nightly/u);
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

test('library doc tests are named with notRun and init prints the cargo nextest --test-threads 1 note', async (t) => {
  // Real-world BurntSushi/ripgrep shape: library crates with doc tests alongside a binary and
  // non-Rust/ignored doc fences or doctest = false crates.
  const ripgrepLike: Files = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/globset", "crates/cli", "crates/nodoc"]\n',
    'Cargo.lock': '',
    'crates/globset/Cargo.toml': pkg('globset'),
    'crates/globset/src/lib.rs': [
      '//! ```no_run',
      '//! let x = 1;',
      '//! ```',
      '#[test] fn set_works() {}',
    ].join('\n'),
    'crates/cli/Cargo.toml': pkg('rg-cli'),
    'crates/cli/src/main.rs': '/// ```\n/// let bin_only = true;\n/// ```\n#[test] fn runs() {}\n',
    'crates/nodoc/Cargo.toml': pkg('nodoc') + '[lib]\ndoctest = false\n',
    'crates/nodoc/src/lib.rs': '/// ```rust\n/// assert!(true);\n/// ```\n#[test] fn ok() {}\n',
  };
  const answer = setup(ripgrepLike);
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(answer.notRun, [
    {
      folder: 'crates/globset',
      file: 'crates/globset/Cargo.toml',
      reason: 'has doc tests, which cargo nextest does not run because they write no report',
    },
  ]);

  // Non-Rust and ignored code fences in a library do not produce a false doc-test warning.
  const nonDocAnswer = setup({
    'Cargo.toml': pkg('plain'),
    'src/lib.rs': [
      '/// ```text',
      '/// not rust',
      '/// ```',
      '/// ```ignore',
      '/// skipped()',
      '/// ```',
      '#[test] fn ok() {}',
    ].join('\n'),
  });
  if (typeof nonDocAnswer === 'string') assert.fail(nonDocAnswer);
  assert.equal(nonDocAnswer.notRun, undefined);

  // Tilde fences, block doc comments without leading stars, and #![doc = include_str!(...)] also count.
  for (const [label, extra] of [
    [
      'tilde fence',
      { 'src/lib.rs': '/// ~~~rust\n/// assert!(true);\n/// ~~~\n#[test] fn ok() {}' },
    ],
    [
      'block doc without stars',
      { 'src/lib.rs': '/**\n```\nlet x = 1;\n```\n*/\n#[test] fn ok() {}' },
    ],
    [
      'include_str readme doc test',
      {
        'README.md': '# Demo\n\n```rust\nlet x = 1;\n```\n',
        'src/lib.rs': '#![doc = include_str!("../README.md")]\n#[test] fn ok() {}',
      },
    ],
  ] as const) {
    const found = setup({ 'Cargo.toml': pkg('demo'), ...extra });
    if (typeof found === 'string') assert.fail(`${label}: ${found}`);
    assert.equal(found.notRun?.length, 1, label);
  }
  const plainReadme = setup({
    'Cargo.toml': pkg('demo'),
    'README.md': '# Demo\n\n~~~text\nnot code\n~~~\n',
    'src/lib.rs': '#![doc = include_str!("../README.md")]\n#[test] fn ok() {}',
  });
  if (typeof plainReadme === 'string') assert.fail(plainReadme);
  assert.equal(plainReadme.notRun, undefined);

  // `temrax init` reports notRun in JSON and prints both notRun and the --test-threads 1 note.
  const shown: string[] = [];
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, ripgrepLike);
  const exit = await run(['init', '--repository', repository], {
    ...host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => '',
    }),
  });
  assert.equal(exit, EXIT.passed, lines.at(-1));
  const json = JSON.parse(lines.at(-1)!);
  assert.deepEqual(json.notRun, [
    {
      technology: 'Rust',
      folder: 'crates/globset',
      file: 'crates/globset/Cargo.toml',
      reason: 'has doc tests, which cargo nextest does not run because they write no report',
    },
  ]);
  const output = shown.join('\n');
  assert.match(output, /cargo nextest.*--test-threads 1/u);
  assert.match(output, /doc tests.*write no report/u);
});

test('a second init preserves existing Rust --package commands unchanged', async (t) => {
  const { root, host, lines } = makeHost(t);
  const legacyConfig = `${JSON.stringify(
    {
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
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
                'orders',
              ],
              format: 'junit-xml',
              reports: [{ files: 'target/nextest/ci/junit.xml' }],
            },
          ],
          environment: ['CARGO_HOME', 'RUSTUP_HOME'],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
    null,
    2,
  )}\n`;
  const repository = makeRepository(root, { ...workspace, 'temrax.config.json': legacyConfig });
  assert.equal(await run(['init', '--repository', repository], host), EXIT.passed, lines.at(-1));
  assert.equal(readFileSync(join(repository, 'temrax.config.json'), 'utf8'), legacyConfig);
});

test('V1.175: outside-workspace Rust refusal distinguishes omitted workspace members from independent projects and stays quote-safe', async (t) => {
  // 1. Omitted crates under a parent [workspace] (not in members, not in exclude, no own [workspace]):
  //    Cargo refuses to run inside them until they are added to members or made independent.
  const { root, host, lines } = makeHost(t);
  const omittedRepo = makeRepository(root, {
    'src-tauri/Cargo.toml': '[workspace]\nmembers = ["app"]\nresolver = "2"\n',
    'src-tauri/app/Cargo.toml': pkg('app'),
    'src-tauri/app/src/lib.rs': 'pub fn run() {}\n',
    'src-tauri/crates/streamline-fg/Cargo.toml': pkg('streamline-fg'),
    'src-tauri/crates/streamline-fg/src/lib.rs': '#[test] fn works() {}\n',
    'src-tauri/tools/streamline-sdk-audit/Cargo.toml': pkg('streamline-sdk-audit'),
    'src-tauri/tools/streamline-sdk-audit/src/lib.rs': '#[test] fn audits() {}\n',
  });
  assert.equal(await run(['init', '--repository', omittedRepo], host), EXIT.refused);
  const omittedMsg = String(JSON.parse(lines.at(-1)!).message);
  assert.match(omittedMsg, /Found Rust in "src-tauri"\./u);
  assert.match(
    omittedMsg,
    /Most Rust tests are in projects that the workspace of Cargo\.toml does not hold: crates\/streamline-fg, tools\/streamline-sdk-audit\./u,
  );
  assert.match(omittedMsg, /\[workspace\]\.members.*\[workspace\]\.exclude.*\[workspace\]/u);
  assert.match(omittedMsg, /cargo nextest run --profile ci --workspace/u);

  // 2. Independent excluded crates (listed in parent [workspace].exclude) or crates with own [workspace]:
  //    give independent-project guidance without asking to fix omitted membership.
  const excludedAns = setup({
    'Cargo.toml':
      '[workspace]\nmembers = ["app"]\nexclude = ["crates/streamline-fg"]\nresolver = "2"\n',
    'app/Cargo.toml': pkg('app'),
    'app/src/lib.rs': 'pub fn run() {}\n',
    'crates/streamline-fg/Cargo.toml': pkg('streamline-fg'),
    'crates/streamline-fg/src/lib.rs': '#[test] fn works() {}\n',
  });
  assert.equal(typeof excludedAns, 'string');
  assert.match(String(excludedAns), /independent projects should be verified/u);
  assert.doesNotMatch(String(excludedAns), /check workspace membership/u);

  const ownWorkspaceAns = setup({
    'Cargo.toml': '[workspace]\nmembers = ["app"]\nresolver = "2"\n',
    'app/Cargo.toml': pkg('app'),
    'app/src/lib.rs': 'pub fn run() {}\n',
    'crates/standalone/Cargo.toml': `${pkg('standalone')}\n[workspace]\n`,
    'crates/standalone/src/lib.rs': '#[test] fn works() {}\n',
  });
  assert.equal(typeof ownWorkspaceAns, 'string');
  assert.match(String(ownWorkspaceAns), /independent projects should be verified/u);
  assert.doesNotMatch(String(ownWorkspaceAns), /check workspace membership/u);

  // 3. Outer folder containing a single quote (`owner's app`) must never emit broken single quotes.
  const { root: root2, host: host2, lines: lines2 } = makeHost(t);
  const quotedOuter = makeRepository(root2, {
    "owner's app/Cargo.toml":
      '[workspace]\nmembers = ["app"]\nexclude = ["crates/streamline-fg"]\nresolver = "2"\n',
    "owner's app/app/Cargo.toml": pkg('app'),
    "owner's app/app/src/lib.rs": 'pub fn run() {}\n',
    "owner's app/crates/streamline-fg/Cargo.toml": pkg('streamline-fg'),
    "owner's app/crates/streamline-fg/src/lib.rs": '#[test] fn works() {}\n',
  });
  assert.equal(await run(['init', '--repository', quotedOuter], host2), EXIT.refused);
  const quotedMsg = String(JSON.parse(lines2.at(-1)!).message);
  assert.match(quotedMsg, /independent projects should be verified/u);
  assert.doesNotMatch(quotedMsg, /'owner's app/u);

  // 4. Valid counterpart: when the workspace holds the tested crate, init configures it automatically.
  const inWorkspace = setup({
    'Cargo.toml': '[workspace]\nmembers = ["crates/streamline-fg"]\nresolver = "2"\n',
    'crates/streamline-fg/Cargo.toml': pkg('streamline-fg'),
    'crates/streamline-fg/src/lib.rs': '#[test] fn works() {}\n',
  });
  assert.ok(typeof inWorkspace !== 'string', String(inWorkspace));
  assert.equal(inWorkspace.commands.length, 1);
});

test('hasActiveNightlyFeature evaluates cfg_attr(not(test), feature(...)) as inactive', () => {
  assert.equal(
    hasActiveNightlyFeature('#![cfg_attr(not(test), feature(unstable_api))]\n', () => false),
    false,
  );
  assert.equal(
    hasActiveNightlyFeature('#![cfg_attr(test, feature(test))]\n', () => false),
    true,
  );
  assert.equal(
    hasActiveNightlyFeature('#![cfg_attr(not(feature = "stable"), feature(raw))]\n', () => false),
    true,
  );
});

test('V1.299: Rust --manifest-path carries unconditional workspace-member path features without guessing optional or external deps', () => {
  // crossbeam-rs/crossbeam shape: root crate unconditionally depends on workspace member `utils`
  // with `features = ["atomic"]`, while `utils` declares `default = ["std"]` and `atomic = ["atomic-maybe-uninit"]`.
  const crossbeam = setup({
    'Cargo.toml':
      pkg('crossbeam') +
      '[workspace]\nmembers = [".", "utils"]\nresolver = "2"\n' +
      '[dependencies]\n' +
      'utils = { version = "0.8.18", path = "utils", default-features = false, features = ["atomic", "std"] }\n',
    'src/lib.rs': '#[test] fn root_ok() {}\n',
    'utils/Cargo.toml':
      pkg('utils') +
      '[features]\ndefault = ["std"]\nstd = []\natomic = ["atomic-maybe-uninit"]\n' +
      '[dependencies]\natomic-maybe-uninit = { version = "0.3", optional = true }\n',
    'utils/src/lib.rs': '#[test] fn utils_ok() {}\n',
  });
  assert.ok(typeof crossbeam !== 'string', String(crossbeam));
  const utilsCmd = crossbeam.commands.find((c) => c.args?.includes('utils/Cargo.toml'));
  assert.ok(utilsCmd, JSON.stringify(crossbeam.commands));
  // `std` is already in default, so only non-default `atomic` is forwarded.
  assert.deepEqual(utilsCmd.args?.slice(-4), [
    '--manifest-path',
    'utils/Cargo.toml',
    '--features',
    'atomic',
  ]);
  const rootCmd = crossbeam.commands.find((c) => c.args?.includes('Cargo.toml'));
  assert.ok(rootCmd && !rootCmd.args?.includes('--features'));

  // Negative/refusal twins: optional dep, crates.io dep without `path`, non-member outsider,
  // or undeclared feature must NOT add `--features` and must keep gated tests in `notRun`.
  const baseUtils = {
    'utils/Cargo.toml': pkg('utils') + '[features]\ndefault = ["std"]\nstd = []\natomic = []\n',
    'utils/src/lib.rs': '#[test] fn base() {}\n#[test]\n#[cfg(feature = "atomic")]\nfn atom() {}\n',
  };
  for (const [label, extra] of [
    [
      'optional dependency',
      {
        'Cargo.toml':
          pkg('root') +
          '[workspace]\nmembers = [".", "utils"]\n' +
          '[dependencies]\nutils = { path = "utils", optional = true, features = ["atomic"] }\n',
        'src/lib.rs': '#[test] fn ok() {}\n',
      },
    ],
    [
      'crates.io namesake without path',
      {
        'Cargo.toml':
          pkg('root') +
          '[workspace]\nmembers = [".", "utils"]\n' +
          '[dependencies]\nutils = { version = "0.8", features = ["atomic"] }\n',
        'src/lib.rs': '#[test] fn ok() {}\n',
      },
    ],
    [
      'outsider manifest outside workspace members',
      {
        'Cargo.toml': '[workspace]\nmembers = ["utils"]\n',
        'outside/Cargo.toml':
          pkg('outside') + '[dependencies]\nutils = { path = "../utils", features = ["atomic"] }\n',
      },
    ],
    [
      'undeclared feature name',
      {
        'Cargo.toml':
          pkg('root') +
          '[workspace]\nmembers = [".", "utils"]\n' +
          '[dependencies]\nutils = { path = "utils", features = ["ghost"] }\n',
        'src/lib.rs': '#[test] fn ok() {}\n',
      },
    ],
  ] as const) {
    const res = setup({ ...baseUtils, ...extra });
    assert.ok(typeof res !== 'string', `${label}: ${String(res)}`);
    const cmd = res.commands.find((c) => c.args?.includes('utils/Cargo.toml'));
    assert.ok(cmd && !cmd.args?.includes('--features'), `${label}: ${JSON.stringify(cmd?.args)}`);
    assert.ok(
      res.notRun?.some((e) => e.folder === 'utils' && e.reason.includes('atomic')),
      `${label}: ${JSON.stringify(res.notRun)}`,
    );
  }

  // Root selected via `--workspace ... -E package(=...)` must NOT append `--features`
  // because `--workspace` already unifies features and rejects member-only `--features`.
  const defaultOther = setup({
    'Cargo.toml':
      pkg('root') +
      '[workspace]\nmembers = [".", "sub"]\ndefault-members = ["sub"]\n' +
      '[features]\nfast = []\n',
    'src/lib.rs': '#[test] fn root_ok() {}\n',
    'sub/Cargo.toml': pkg('sub') + '[dependencies]\nroot = { path = "..", features = ["fast"] }\n',
    'sub/src/lib.rs': '#[test] fn sub_ok() {}\n',
  });
  assert.ok(typeof defaultOther !== 'string', String(defaultOther));
  const wsRootCmd = defaultOther.commands.find((c) => c.args?.includes('--workspace'));
  assert.ok(wsRootCmd && !wsRootCmd.args?.includes('--features'), JSON.stringify(wsRootCmd?.args));

  // Source-only nightly sibling member (`#![feature(portable_simd)]` in lib.rs, no nightly toolchain):
  // client is omitted as nightly and must NOT leak `--features fast` to `utils`.
  const sourceNightlyBase = {
    'Cargo.toml': '[workspace]\nmembers = ["client", "utils"]\nresolver = "2"\n',
    'client/Cargo.toml':
      pkg('client') + '[dependencies]\nutils = { path = "../utils", features = ["fast"] }\n',
    'utils/Cargo.toml': pkg('utils') + '[features]\nfast = []\n',
    'utils/src/lib.rs':
      '#[test] fn base() {}\n#[test]\n#[cfg(feature = "fast")]\nfn fast_test() {}\n',
  };
  const nightlyClient = setup({
    ...sourceNightlyBase,
    'client/src/lib.rs': '#![feature(portable_simd)]\n#[test] fn simd_ok() {}\n',
  });
  assert.ok(typeof nightlyClient !== 'string', String(nightlyClient));
  assert.equal(nightlyClient.commands.length, 1);
  assert.deepEqual(nightlyClient.commands[0]!.args?.slice(-2), [
    '--manifest-path',
    'utils/Cargo.toml',
  ]);
  assert.ok(!nightlyClient.commands[0]!.args?.includes('--features'));
  assert.ok(
    nightlyClient.notRun?.some((e) => e.folder === 'utils' && e.reason.includes('fast')),
    JSON.stringify(nightlyClient.notRun),
  );
  assert.ok(
    nightlyClient.notRun?.some((e) => e.folder === 'client' && e.reason.includes('nightly')),
    JSON.stringify(nightlyClient.notRun),
  );

  // Valid stable twin: removing `#![feature(portable_simd)]` keeps both commands and forwards `--features fast`.
  const stableClient = setup({
    ...sourceNightlyBase,
    'client/src/lib.rs': '#[test] fn plain_ok() {}\n',
  });
  assert.ok(typeof stableClient !== 'string', String(stableClient));
  assert.equal(stableClient.commands.length, 2);
  const stableUtils = stableClient.commands.find((c) => c.args?.includes('utils/Cargo.toml'));
  assert.deepEqual(stableUtils?.args?.slice(-4), [
    '--manifest-path',
    'utils/Cargo.toml',
    '--features',
    'fast',
  ]);
  assert.equal(stableClient.notRun, undefined);
});

test('rust-url keeps its custom WPT binary out of nextest without losing the check', () => {
  const manifest =
    pkg('url') + '[[test]]\nname = "url_wpt"\npath = "tests/wpt.rs"\nharness = false # custom main';
  const crates = {
    'Cargo.toml': '[workspace]\nmembers = ["url", "idna"]',
    'Cargo.lock': '',
    'url/Cargo.toml': manifest,
    'url/src/lib.rs': '#[test] fn parse() {}',
    'url/tests/wpt.rs': 'fn main() {}',
    'idna/Cargo.toml': pkg('idna'),
    'idna/src/lib.rs': '#[test] fn decode() {}',
  };
  const plan = setup(crates);
  if (typeof plan === 'string') assert.fail(plan);
  const normal = plan.commands.find(({ args }) => args?.includes('idna/Cargo.toml'));
  assert.equal(normal?.format, 'junit-xml');
  assert.ok(!normal?.args?.includes('-E'));
  const url = plan.commands.filter(({ args }) => args?.includes('url/Cargo.toml'));
  const regular = url.find(({ args }) => args?.[0] === 'nextest');
  assert.equal(regular?.format, 'junit-xml');
  assert.ok(regular?.args?.includes('not (kind(test) and binary(=url_wpt))'));
  const custom = url.find(({ args }) => args?.[0] === 'test');
  assert.equal(custom?.format, 'exit-code');
  assert.equal(custom?.reports, 'stdout');
  assert.deepEqual(custom?.args, [
    'test',
    '--frozen',
    '--manifest-path',
    'url/Cargo.toml',
    '--test',
    'url_wpt',
  ]);

  const standard = setup({ ...crates, 'url/Cargo.toml': manifest.replace('false', 'true') });
  if (typeof standard === 'string') assert.fail(standard);
  assert.equal(standard.commands.length, 2);
  assert.ok(standard.commands.every(({ args }) => args?.[0] === 'nextest' && !args.includes('-E')));
});

test('a custom-only crate needs no nextest profile and skips disabled features', async (t) => {
  const result = await init(t, {
    'Cargo.toml':
      pkg('web') +
      [
        '[[test]]',
        'name = "web"',
        'harness = false',
        '[[test]]',
        'name = "extra"',
        'harness = false',
        'required-features = ["extra"]',
        '[features]',
        'extra = []',
      ].join('\n'),
    'tests/web.rs': 'fn main() {}',
    'tests/extra.rs': 'fn main() {}',
  });
  const commands = result.evidence.stack.commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].tool, 'cargo');
  assert.deepEqual(commands[0].args, ['test', '--offline', '--test', 'web']);
  assert.equal(commands[0].format, 'exit-code');
  assert.equal(commands[0].reports, 'stdout');
});

test('a custom root target does not broaden the nextest workspace selection', () => {
  const plan = setup({
    ...workspace,
    'Cargo.toml':
      pkg('shop') + '[[test]]\nname = "wpt"\nharness = false\n' + workspace['Cargo.toml'],
    'tests/wpt.rs': 'fn main() {}',
  });
  if (typeof plan === 'string') assert.fail(plan);
  const root = plan.commands.find(({ args }) => args?.includes('-E'))!;
  assert.ok(root.args?.includes('package(=shop) and not (kind(test) and binary(=wpt))'));
  const custom = plan.commands.find(({ args }) => args?.[0] === 'test');
  assert.deepEqual(custom?.args, ['test', '--frozen', '--package', 'shop', '--test', 'wpt']);
});
