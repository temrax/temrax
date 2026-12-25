// Ruby preset (`docs/technologies/ruby.md`): Bundler + RSpec native JSON setup, `--options .rspec`
// pinning, Minitest detection strictly by tracked test files (never Gemfile/Gemfile.lock),
// point-13 refusals (Cucumber features, nested/stray specs, Minitest, missing Gemfile), and
// non-blocking Ruby folders without specs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { rspecJson } from '../src/commands/formats/rspec-json.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, markers } from '../src/presets/ruby.ts';
import { git } from './support/gate-world.ts';
import { commitAll, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

function initProject(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'project');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  return {
    folder,
    async init(...options: string[]) {
      const exit = await run(['init', '--repository', folder, ...options], host);
      return { exit, answer: JSON.parse(lines.at(-1)!) };
    },
  };
}

function commandOf(files: Readonly<Record<string, string>>) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', `expected command, got refusal: ${String(answer)}`);
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment };
}

test('Bundler + RSpec project writes rspec-json command and pins tracked .rspec', () => {
  assert.deepEqual(markers, ['Gemfile', 'gems.rb', '.rspec', '*.gemspec']);

  const withDotRspec = commandOf({
    Gemfile: 'gem "rspec"\n',
    'Gemfile.lock': 'GEM\n  specs:\n    minitest (5.26.2)\n    rspec (3.13.2)\n',
    '.rspec': '--require spec_helper\n',
    'spec/tax/calculator_spec.rb': '',
  });
  assert.equal(withDotRspec.name, 'rspec');
  assert.equal(withDotRspec.tool, 'bundle');
  assert.deepEqual(withDotRspec.args, [
    'exec',
    'rspec',
    '--options',
    '.rspec',
    '--format',
    'json',
    '--out',
    '{reports}/rspec.json',
  ]);
  assert.equal(withDotRspec.format, 'rspec-json');
  assert.deepEqual(withDotRspec.reports, [{ files: '{reports}/rspec.json' }]);
  assert.deepEqual(withDotRspec.environment, [
    'BUNDLE_PATH',
    'BUNDLE_USER_CONFIG',
    'GEM_HOME',
    'GEM_PATH',
  ]);

  // Without a tracked .rspec file, omit --options; Bundler gems.rb is also accepted.
  const withoutDotRspec = commandOf({
    'gems.rb': 'gem "rspec"\n',
    'spec/billing/invoice_spec.rb': '',
  });
  assert.deepEqual(withoutDotRspec.args, [
    'exec',
    'rspec',
    '--format',
    'json',
    '--out',
    '{reports}/rspec.json',
  ]);
});

test('minitest in Gemfile or Gemfile.lock never stops an RSpec project (Rails/ActiveSupport)', () => {
  const railsRspec = commandOf({
    Gemfile: 'gem "rails"\ngem "minitest"\ngem "rspec-rails"\n',
    'Gemfile.lock': 'GEM\n  specs:\n    activesupport (8.0.0)\n      minitest (>= 5.1)\n',
    'spec/models/order_spec.rb': '',
  });
  assert.equal(railsRspec.tool, 'bundle');
  assert.equal(railsRspec.format, 'rspec-json');
});

test('Minitest, Cucumber, nested specs, and RSpec without Gemfile are refused', () => {
  const minitestOnly = commands(
    project({
      Gemfile: 'gem "minitest"\n',
      'test/tax_test.rb': '',
    }),
  );
  assert.equal(typeof minitestOnly, 'string');
  assert.match(minitestOnly as string, /Minitest.*minitest-junit.*--test-command/u);

  // Prefix form test/test_*.rb is also recognized as Minitest (while test/test_helper.rb is not).
  const minitestPrefix = commands(
    project({
      Gemfile: 'gem "minitest"\n',
      'test/test_tax.rb': '',
    }),
  );
  assert.equal(typeof minitestPrefix, 'string');
  assert.match(minitestPrefix as string, /Minitest/u);

  const minitestOutsideTest = commands(
    project({
      Gemfile: 'gem "minitest"\n',
      'lib/tax_test.rb': 'require "minitest/autorun"\n',
    }),
  );
  assert.equal(typeof minitestOutsideTest, 'string');
  assert.match(minitestOutsideTest as string, /Minitest/u);

  // Real-world jwt/ruby-jwt v3.5.0 shape: helper files like spec/spec_support/test_keys.rb inside
  // spec/ (and non-minitest files outside test/) are not Minitest.
  const rubyJwt = commandOf({
    Gemfile: 'source "https://rubygems.org"\ngemspec\n',
    'ruby-jwt.gemspec': 'spec.add_development_dependency "rspec"\n',
    '.rspec': '--require spec_helper\n',
    'spec/spec_support/test_keys.rb': 'module TestKeys; end\n',
    'spec/jwt/jwk_spec.rb': 'RSpec.describe "JWK" do end\n',
    'lib/test_helper.rb': 'module Helper; end\n',
  });
  assert.equal(rubyJwt.tool, 'bundle');
  assert.equal(rubyJwt.format, 'rspec-json');

  // Even when Gemfile mentions minitest, a file inside spec/ that requires nothing or a file
  // outside spec/ that does not require minitest does not trigger Minitest detection.
  const nonMinitestOutsideSpec = commandOf({
    Gemfile: 'gem "rspec"\ngem "minitest"\n',
    'spec/spec_support/test_keys.rb': 'require "minitest"\n',
    'spec/order_spec.rb': '',
    'lib/test_utils.rb': 'module TestUtils; end\n',
  });
  assert.equal(nonMinitestOutsideSpec.format, 'rspec-json');

  const mixed = commands(
    project({
      Gemfile: 'gem "rspec"\n',
      'spec/tax_spec.rb': '',
      'test/billing_test.rb': '',
    }),
  );
  assert.equal(typeof mixed, 'string');
  assert.match(mixed as string, /both RSpec.*Minitest/u);

  const noGemfile = commands(
    project({
      'billing.gemspec': '',
      'spec/tax_spec.rb': '',
    }),
  );
  assert.equal(typeof noGemfile, 'string');
  assert.match(noGemfile as string, /without a Gemfile.*--test-command/u);

  const outsideSpec = commands(
    project({
      Gemfile: 'gem "rspec"\n',
      'specs/tax_spec.rb': '',
    }),
  );
  assert.equal(typeof outsideSpec, 'string');
  assert.match(outsideSpec as string, /specs\/tax_spec\.rb/u);

  // Nested engine specs beside root spec/ would be silently skipped by root `bundle exec rspec`.
  const nestedEngine = commands(
    project({
      Gemfile: 'gem "rspec"\n',
      'spec/app_spec.rb': '',
      'engines/billing/spec/invoice_spec.rb': '',
    }),
  );
  assert.equal(typeof nestedEngine, 'string');
  assert.match(nestedEngine as string, /engines\/billing\/spec\/invoice_spec\.rb/u);

  const cucumber = commands(
    project({
      Gemfile: 'gem "rspec"\ngem "cucumber"\n',
      'spec/app_spec.rb': '',
      'features/checkout.feature': '',
    }),
  );
  assert.equal(typeof cucumber, 'string');
  assert.match(cucumber as string, /Cucumber.*features\/checkout\.feature/u);

  // Minitest::Spec uses spec/*_spec.rb without declaring rspec in Gemfile.
  const minitestSpec = commands(
    project({
      Gemfile: 'source "https://rubygems.org"\ngem "minitest"\n',
      'spec/tax_spec.rb': 'require "minitest/autorun"\n',
    }),
  );
  assert.equal(typeof minitestSpec, 'string');
  assert.match(minitestSpec as string, /Gemfile does not declare RSpec/u);
});

test('a refused Ruby suite is named by its file with the line that runs every suite', () => {
  const rakefile =
    'require "rake/testtask"\nRake::TestTask.new(:unit) do |t|\n  t.libs << "test"\nend\n';
  const minitest = { Gemfile: 'gem "minitest"\n', 'test/test_core.rb': '' };
  const features = { 'features/cache.feature': '' };
  const refusalOf = (files: Readonly<Record<string, string>>) => {
    const answer = commands(project(files));
    assert.ok(typeof answer === 'string', 'expected a refusal');
    return answer;
  };
  const wordsOf = (refusal: string) =>
    commandWords(/(?<=`)temrax init [^`]+(?=`)/u.exec(refusal)![0])!;
  const rspec = [
    '--test-command',
    'bundle exec rspec --format json --out {reports}/rspec.json',
    '--test-reports',
    '{reports}/rspec.json',
  ];
  const cucumber = [
    '--test-command',
    'bundle exec cucumber --format junit --out {reports}/cucumber',
    '--test-reports',
    '{reports}/cucumber/*.xml',
  ];
  const rake = (task: string) => [
    '--test-command',
    `bundle exec rake ${task} 'TESTOPTS=--junit --junit-filename={reports}/minitest.xml'`,
    ...['--test-reports', '{reports}/minitest.xml'],
  ];
  const both = refusalOf({ ...minitest, ...features, Rakefile: rakefile });
  assert.match(
    both,
    /^Found Cucumber features \(features\/cache\.feature\) and Minitest tests \(test\/test_core\.rb\)\./u,
  );
  assert.deepEqual(wordsOf(both), ['temrax', 'init', ...cucumber, ...rake('unit')]);
  const command = commandWords(rake('unit')[1]!)!;
  assert.deepEqual(command.slice(2), [
    'rake',
    'unit',
    'TESTOPTS=--junit --junit-filename={reports}/minitest.xml',
  ]);
  assert.deepEqual(
    wordsOf(refusalOf({ ...minitest, Rakefile: 'Rake::TestTask.new do |t|\nend\n' })),
    ['temrax', 'init', ...rake('test')],
  );
  // With no Rake task or with two of them only the project knows how all its tests start.
  assert.equal(refusalOf({ ...minitest, Rakefile: rakefile + rakefile }), refusalOf(minitest));
  const plain = refusalOf(minitest);
  assert.match(
    plain,
    /test\/test_core\.rb.*--junit --junit-filename=\{reports\}\/minitest\.xml at its end/u,
  );
  assert.doesNotMatch(plain, /temrax init/u);
  const mixed = refusalOf({ Gemfile: 'gem "rspec"\n', 'spec/tax_spec.rb': '', ...features });
  assert.deepEqual(wordsOf(mixed), [
    ...['temrax', 'init', ...rspec, ...cucumber],
    ...['--test-format', 'rspec-json', '--test-format', 'junit-xml'],
  ]);
});

test('RSpec beside test-unit (test/unit/*.rb) or a custom Rakefile pattern sets up RSpec and names notRun', async (t) => {
  const withTestUnit = initProject(t, {
    Gemfile: 'gem "rspec"\n',
    'spec/order_spec.rb': 'RSpec.describe "Order" do end\n',
    'test/unit/order.rb':
      'require "test/unit"\nclass OrderTest < Test::Unit::TestCase\n  def test_ok; end\nend\n',
  });
  const unitRes = await withTestUnit.init();
  assert.equal(unitRes.exit, EXIT.passed, JSON.stringify(unitRes.answer));
  assert.ok(
    unitRes.answer.notRun.some((e: { file: string }) => e.file === 'test/unit/order.rb'),
    JSON.stringify(unitRes.answer.notRun),
  );

  // Codex 2 Major 3: explicit test-unit files named *_test.rb or test_*.rb under test/ still
  // configure RSpec and report test-unit under notRun (including root-qualified ::Test::Unit::TestCase
  // with no require in the file), while ambiguous/Minitest files still refuse.
  for (const [name, body] of [
    [
      'test/unit/order_test.rb',
      'require "test/unit"\nclass OrderTest < Test::Unit::TestCase\n  def test_ok; end\nend\n',
    ],
    [
      'test/unit/test_order.rb',
      'require "test/unit"\nclass OrderTest < Test::Unit::TestCase\n  def test_ok; end\nend\n',
    ],
    [
      'test/unit/order_test.rb',
      'class OrderTest < ::Test::Unit::TestCase\n  def test_ok; end\nend\n',
    ],
  ] as const) {
    const namedTestUnit = initProject(t, {
      Gemfile: 'gem "rspec"\ngem "test-unit"\n',
      'spec/cart_spec.rb': 'RSpec.describe "Cart" do end\n',
      [name]: body,
    });
    const res = await namedTestUnit.init();
    assert.equal(res.exit, EXIT.passed, `${name}: ${JSON.stringify(res.answer)}`);
    assert.ok(
      res.answer.notRun.some((e: { file: string }) => e.file === name),
      `${name}: ${JSON.stringify(res.answer.notRun)}`,
    );
  }

  for (const [label, body] of [
    ['ambiguous without test-unit content', 'class OrderTest; def test_ok; end; end\n'],
    [
      'explicit minitest require',
      'require "minitest/autorun"\nclass OrderTest < Minitest::Test; end\n',
    ],
    [
      'both test-unit and minitest require',
      'require "test/unit"\nrequire "minitest/autorun"\nclass OrderTest < ::Test::Unit::TestCase; end\n',
    ],
  ] as const) {
    const realMinitest = initProject(t, {
      Gemfile: 'gem "rspec"\ngem "test-unit"\n',
      'spec/cart_spec.rb': 'RSpec.describe "Cart" do end\n',
      'test/unit/order_test.rb': body,
    });
    const res = await realMinitest.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported');
    assert.match(String(res.answer.message), /Minitest/u);
  }

  // Solo test-unit without RSpec stops cleanly naming test/unit/order.rb.
  const soloTestUnit = initProject(t, {
    Gemfile: 'gem "test-unit"\n',
    'test/unit/order.rb':
      'require "test/unit"\nclass OrderTest < Test::Unit::TestCase\n  def test_ok; end\nend\n',
  });
  const soloUnitRes = await soloTestUnit.init();
  assert.equal(soloUnitRes.exit, EXIT.refused);
  assert.equal(soloUnitRes.answer.refusal, 'stack_unknown');
  assert.match(String(soloUnitRes.answer.message), /test\/unit\/order\.rb/u);

  // Rakefile with custom test pattern sets up RSpec and names Rakefile in notRun.
  const customRake = initProject(t, {
    Gemfile: 'gem "rspec"\n',
    'spec/order_spec.rb': 'RSpec.describe "Order" do end\n',
    Rakefile:
      'require "rspec/core/rake_task"\nRSpec::Core::RakeTask.new(:spec) do |t|\n  t.pattern = "spec/unit/**/*_spec.rb"\nend\n',
  });
  const rakeRes = await customRake.init();
  assert.equal(rakeRes.exit, EXIT.passed, JSON.stringify(rakeRes.answer));
  assert.ok(
    rakeRes.answer.notRun.some((e: { file: string }) => e.file === 'Rakefile'),
    JSON.stringify(rakeRes.answer.notRun),
  );

  // Standard Rakefile without custom pattern produces no notRun entry.
  const plainRake = initProject(t, {
    Gemfile: 'gem "rspec"\n',
    'spec/order_spec.rb': 'RSpec.describe "Order" do end\n',
    Rakefile: 'require "rspec/core/rake_task"\nRSpec::Core::RakeTask.new(:spec)\n',
  });
  const plainRakeRes = await plainRake.init();
  assert.equal(plainRakeRes.exit, EXIT.passed, JSON.stringify(plainRakeRes.answer));
  assert.equal(plainRakeRes.answer.notRun, undefined);
});

test('mixed repository refuses larger unstartable Ruby suites and names smaller ones under notRun', async (t) => {
  const nodeWeb = {
    'web/package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'web/test/sum.test.js': '',
  };

  for (const [label, rubyFiles, pattern] of [
    [
      'Minitest',
      {
        'api/Gemfile': 'gem "minitest"\n',
        'api/test/invoice_test.rb': '',
        'api/test/payment_test.rb': '',
      },
      /Minitest/u,
    ],
    [
      'specs outside spec/',
      {
        'api/Gemfile': 'gem "rspec"\n',
        'api/specs/invoice_spec.rb': '',
        'api/specs/payment_spec.rb': '',
      },
      /specs\/invoice_spec\.rb/u,
    ],
    [
      'nested engine spec beside root spec/',
      {
        'api/Gemfile': 'gem "rspec"\n',
        'api/spec/root_spec.rb': '',
        'api/engines/billing/spec/invoice_spec.rb': '',
      },
      /engines\/billing\/spec\/invoice_spec\.rb/u,
    ],
    [
      'Cucumber features',
      {
        'api/Gemfile': 'gem "cucumber"\n',
        'api/features/order.feature': '',
        'api/features/payment.feature': '',
      },
      /features\/order\.feature/u,
    ],
    [
      'RSpec without Gemfile',
      {
        'api/.rspec': '--require spec_helper\n',
        'api/spec/invoice_spec.rb': '',
        'api/spec/payment_spec.rb': '',
      },
      /without a Gemfile/u,
    ],
  ] as const) {
    const world = initProject(t, { ...nodeWeb, ...rubyFiles });
    const res = await world.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(res.answer.refusal, 'stack_unsupported');
    assert.match(String(res.answer.message), /Ruby in "api"/u);
    assert.match(String(res.answer.message), pattern);
  }

  // Smaller unstartable Ruby side suite beside a larger JS main suite runs JS and names Ruby in notRun.
  const smallerRuby = initProject(t, {
    ...nodeWeb,
    'web/test/tax.test.js': '',
    'api/Gemfile': 'gem "minitest"\n',
    'api/test/invoice_test.rb': '',
  });
  const sideRes = await smallerRuby.init();
  assert.equal(sideRes.exit, EXIT.passed, JSON.stringify(sideRes.answer));
  assert.equal(sideRes.answer.notRun?.length, 1);
  assert.equal(sideRes.answer.notRun[0].technology, 'Ruby');
  assert.equal(sideRes.answer.notRun[0].folder, 'api');
  assert.match(sideRes.answer.notRun[0].reason, /Minitest/u);
});

test('tracked vendor/ and fixture files are ignored and a Ruby folder without specs stops nobody else', async (t) => {
  assert.deepEqual(
    commands(
      project({
        Gemfile: 'gem "cocoapods"\n',
        'vendor/bundle/gems/rspec/spec/self_spec.rb': '',
        'vendor/bundle/gems/minitest/test/self_test.rb': '',
        'fixtures/sample_spec.rb': '',
      }),
    ),
    { commands: [], environment: [] },
  );

  // Solo Gemfile without specs refuses with stack_unknown.
  const solo = initProject(t, { Gemfile: 'source "https://rubygems.org"\n', 'lib/app.rb': '' });
  const soloRes = await solo.init();
  assert.equal(soloRes.exit, EXIT.refused);
  assert.equal(soloRes.answer.refusal, 'stack_unknown');

  // Untested Gemfile beside a Node project keeps Node without refusing.
  const mixed = initProject(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test "test/**/*.test.js"' } }),
    'test/sum.test.js': '',
    'ios/Gemfile': 'gem "cocoapods"\n',
  });
  const mixedRes = await mixed.init();
  assert.equal(mixedRes.exit, EXIT.passed, JSON.stringify(mixedRes.answer));
  assert.equal(mixedRes.answer.stack, 'node');
});

test('no argument holds a character that the Windows command interpreter changes', () => {
  const command = commandOf({
    Gemfile: 'gem "rspec"\n',
    '.rspec': '--require spec_helper\n',
    'spec/tax_spec.rb': '',
  });
  for (const arg of command.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'ruby');

function judged(file: string, exit: number) {
  const bytes = readFileSync(join(saved, file));
  const reportPath = '{reports}/rspec.json';
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'rspec',
      refusal: null,
      problems: [],
      exit,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: [expectedReports({ files: reportPath }, [])],
      reports: [
        {
          path: reportPath,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    },
    rspecJson,
    () => bytes,
  );
}

test('real RSpec 3.13.7 JSON reports are judged accurately through judgeReports', () => {
  const green = judged('rspec-green.json', 0);
  assert.deepEqual([green.passed, green.skipped, green.failed, green.problems], [5, 0, [], []]);

  const syntax = judged('rspec-syntax-error-spec.json', 1);
  assert.equal(syntax.passed, 2);
  assert.deepEqual(syntax.failed, ['(errors outside of examples)']);

  const empty = judged('rspec-empty-suite.json', 0);
  assert.deepEqual([empty.passed, empty.skipped, empty.failed], [0, 0, []]);

  const allPending = judged('rspec-all-pending.json', 0);
  assert.deepEqual([allPending.passed, allPending.skipped, allPending.failed], [0, 3, []]);
});
