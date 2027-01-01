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

test('RSpec outside spec/ needs the full suite even beside another runner', () => {
  const files = {
    Gemfile: 'gem "rspec"\n',
    'spec/one_spec.rb': '',
    'other/two_spec.rb': '',
  };
  const expected =
    'Found RSpec specs outside spec/ (other/two_spec.rb). Name the full suite with --test-command and --test-reports.';
  assert.equal(commands(project(files)), expected);
  assert.equal(commands(project({ ...files, 'features/order.feature': '' })), expected);
});

test('Cucumber outside features/ needs the full suite even beside root features', () => {
  assert.equal(
    commands(
      project({
        Gemfile: 'gem "cucumber"\n',
        'features/one.feature': '',
        'other/features/two.feature': '',
      }),
    ),
    'Found Cucumber features outside features/ (other/features/two.feature). Name the full suite with --test-command and --test-reports.',
  );
});

test('a feature outside any features folder stops Cucumber and RSpec setup', () => {
  const expected =
    'Found Cucumber features outside features/ (acceptance/two.feature). Name the full suite with --test-command and --test-reports.';
  const feature = { 'acceptance/two.feature': '' };
  assert.equal(
    commands(project({ Gemfile: 'gem "cucumber"\n', 'features/one.feature': '', ...feature })),
    expected,
  );
  assert.equal(
    commands(project({ Gemfile: 'gem "rspec"\n', 'spec/one_spec.rb': '', ...feature })),
    expected,
  );
});

test('a Minitest file ending in _spec.rb keeps its Rake task without RSpec', () => {
  const answer = commands(
    project({
      Gemfile: 'gem "minitest"\n',
      Rakefile:
        'require "rake/testtask"\nRake::TestTask.new(:unit) { |t| t.pattern = "test/*_spec.rb" }\n',
      'test/tax_spec.rb': 'require "minitest/autorun"\n',
    }),
  );
  assert.ok(typeof answer === 'string');
  assert.match(answer, /Minitest.*minitest-junit.*bundle exec rake unit .*minitest\.xml/u);
  assert.doesNotMatch(answer, /RSpec/u);
});

test('a plain spec/ suite keeps the complete Bundler command and report', () => {
  assert.deepEqual(commands(project({ Gemfile: 'gem "rspec"\n', 'spec/one_spec.rb': '' })), {
    commands: [
      {
        name: 'rspec',
        tool: 'bundle',
        args: ['exec', 'rspec', '--format', 'json', '--out', '{reports}/rspec.json'],
        format: 'rspec-json',
        reports: [{ files: '{reports}/rspec.json' }],
      },
    ],
    environment: ['BUNDLE_PATH', 'BUNDLE_USER_CONFIG', 'GEM_HOME', 'GEM_PATH'],
    testFiles: 1,
  });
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

test('V1.192: Rails Minitest gives a runnable command without minitest-junit and configures automatically once declared', async (t) => {
  const railsBase = {
    Gemfile: 'source "https://rubygems.org"\ngem "rails", "~> 8.1"\n',
    'bin/rails': '#!/usr/bin/env ruby\n',
    'config/application.rb': 'module Demo; end\n',
    Rakefile: 'require_relative "config/application"\nRails.application.load_tasks\n',
    'test/models/smoke_test.rb': 'class SmokeTest < ActiveSupport::TestCase; end\n',
  };

  // Without minitest-junit: refuses with the exact Rails command (not TESTOPTS, which Rails ignores)
  // and tells the user to add minitest-junit and re-run temrax init.
  const withoutGem = commands(project(railsBase));
  assert.equal(typeof withoutGem, 'string');
  assert.match(
    withoutGem as string,
    /add the gem minitest-junit to the Gemfile and run temrax init again/u,
  );
  const words = commandWords(/(?<=`)temrax init [^`]+(?=`)/u.exec(withoutGem as string)![0])!;
  assert.deepEqual(words, [
    'temrax',
    'init',
    '--test-command',
    'bundle exec rails test --junit --junit-filename={reports}/minitest.xml',
    '--test-reports',
    '{reports}/minitest.xml',
  ]);

  // Refusal twins: commented-out, =begin/=end block-commented, group-option, or prefix-colliding
  // gem names do NOT count as declared.
  for (const fakeGemfile of [
    `${railsBase.Gemfile}# gem "minitest-junit"\n`,
    `${railsBase.Gemfile}=begin\ngem "minitest-junit"\n=end\n`,
    `${railsBase.Gemfile}gem "minitest", group: "minitest-junit"\n`,
    `${railsBase.Gemfile}gem "minitest-junit-extra"\n`,
  ]) {
    const refused = commands(project({ ...railsBase, Gemfile: fakeGemfile }));
    assert.equal(typeof refused, 'string', fakeGemfile);
    assert.match(refused as string, /minitest-junit/u);
  }

  // Rails system tests beside model tests are surfaced in notRun (default `rails test` excludes
  // `test/system/`), while system-only or non-default `test/test_*.rb` suites refuse cleanly.
  const railsWithSystem = commands(
    project({
      ...railsBase,
      Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
      'test/system/checkout_test.rb': 'class CheckoutTest < ApplicationSystemTestCase; end\n',
    }),
  );
  assert.ok(typeof railsWithSystem !== 'string', String(railsWithSystem));
  assert.equal(railsWithSystem.commands.length, 1);
  assert.equal(railsWithSystem.commands[0]!.name, 'minitest');
  assert.ok(
    railsWithSystem.notRun?.some(
      (entry) =>
        entry.folder === 'test/system' &&
        entry.file === 'test/system/checkout_test.rb' &&
        /test:system/u.test(entry.reason),
    ),
    JSON.stringify(railsWithSystem.notRun),
  );

  const systemOnly = commands(
    project({
      Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
      'bin/rails': railsBase['bin/rails'],
      'config/application.rb': railsBase['config/application.rb'],
      'test/system/checkout_test.rb': 'class CheckoutTest < ApplicationSystemTestCase; end\n',
    }),
  );
  assert.equal(typeof systemOnly, 'string');
  assert.match(systemOnly as string, /test\/system\/checkout_test\.rb/u);
  assert.match(systemOnly as string, /bundle exec rails test:system/u);
  assert.doesNotMatch(systemOnly as string, /add the gem minitest-junit/u);

  // Manual refusal paths with system tests beside model tests (both without reporter and with
  // Cucumber) explicitly note the excluded system suite rather than omitting it silently.
  const modelAndSystemNoGem = commands(
    project({
      ...railsBase,
      'test/system/checkout_test.rb': 'class CheckoutTest < ApplicationSystemTestCase; end\n',
    }),
  );
  assert.equal(typeof modelAndSystemNoGem, 'string');
  assert.match(
    modelAndSystemNoGem as string,
    /excludes Rails system tests \(test\/system\/checkout_test\.rb\)/u,
  );
  assert.match(modelAndSystemNoGem as string, /bundle exec rails test:system/u);

  const modelSystemCucumber = commands(
    project({
      ...railsBase,
      Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
      'test/system/checkout_test.rb': 'class CheckoutTest < ApplicationSystemTestCase; end\n',
      'features/login.feature': 'Feature: Login\n',
    }),
  );
  assert.equal(typeof modelSystemCucumber, 'string');
  assert.match(modelSystemCucumber as string, /Cucumber features \(features\/login\.feature\)/u);
  assert.match(
    modelSystemCucumber as string,
    /excludes Rails system tests \(test\/system\/checkout_test\.rb\)/u,
  );

  // test/dummy (Rails engine dummy app) and test/test_*.rb are outside Rails' default test glob
  // and must refuse cleanly rather than silently configuring `bundle exec rails test`.
  for (const [extraPath, extraBody] of [
    ['test/test_other.rb', 'class OtherTest < ActiveSupport::TestCase; end\n'],
    ['test/dummy/test/models/query_test.rb', 'class QueryTest < ActiveSupport::TestCase; end\n'],
  ] as const) {
    const refused = commands(
      project({
        ...railsBase,
        Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
        [extraPath]: extraBody,
      }),
    );
    assert.equal(typeof refused, 'string', extraPath);
    assert.match(refused as string, /Minitest/u);
  }
  const dummyOnly = commands(
    project({
      Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
      'bin/rails': railsBase['bin/rails'],
      'config/application.rb': railsBase['config/application.rb'],
      'test/dummy/test/models/query_test.rb': 'class QueryTest < ActiveSupport::TestCase; end\n',
    }),
  );
  assert.equal(typeof dummyOnly, 'string');
  assert.match(dummyOnly as string, /test\/dummy\/test\/models\/query_test\.rb/u);

  // With minitest-junit declared in Gemfile (or Gemfile.lock): auto-configures bundle exec rails test
  // with JUnit output and Bundler/Gem environment variables.
  for (const files of [
    { ...railsBase, Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n` },
    {
      ...railsBase,
      'Gemfile.lock': 'GEM\n  specs:\n    minitest-junit (0.5.0)\n    rails (8.1.0)\n',
    },
  ]) {
    const cmd = commandOf(files);
    assert.equal(cmd.name, 'minitest');
    assert.equal(cmd.tool, 'bundle');
    assert.deepEqual(cmd.args, [
      'exec',
      'rails',
      'test',
      '--junit',
      '--junit-filename={reports}/minitest.xml',
    ]);
    assert.equal(cmd.format, 'junit-xml');
    assert.deepEqual(cmd.reports, [{ files: '{reports}/minitest.xml' }]);
    assert.deepEqual(cmd.environment, [
      'BUNDLE_PATH',
      'BUNDLE_USER_CONFIG',
      'GEM_HOME',
      'GEM_PATH',
    ]);
    for (const arg of cmd.args!) assert.doesNotMatch(arg, /["%!^&|<>]/u);
  }

  // Mixed Rails app with both RSpec and Minitest + minitest-junit configures both commands.
  const mixedRails = commands(
    project({
      ...railsBase,
      Gemfile: `${railsBase.Gemfile}gem "rspec-rails"\ngem "minitest-junit"\n`,
      'spec/models/order_spec.rb': 'RSpec.describe "Order" do end\n',
    }),
  );
  assert.ok(typeof mixedRails !== 'string', String(mixedRails));
  assert.deepEqual(
    mixedRails.commands.map((c) => [c.name, c.format]),
    [
      ['rspec', 'rspec-json'],
      ['minitest', 'junit-xml'],
    ],
  );

  // Rails + minitest-junit + Cucumber still refuses and includes the Rails command alongside Cucumber.
  const withCucumber = commands(
    project({
      ...railsBase,
      Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\n`,
      'features/login.feature': 'Feature: Login\n',
    }),
  );
  assert.equal(typeof withCucumber, 'string');
  assert.match(withCucumber as string, /Cucumber features \(features\/login\.feature\)/u);
  assert.match(withCucumber as string, /bundle exec rails test --junit/u);

  // Copying the printed `temrax init ...` command AND appending the exact options after `; add `
  // must pass real `temrax init` BOTH with RSpec in the mix (4 explicit formats) and without RSpec (0 formats).
  for (const [label, extraFiles, expectedCount] of [
    [
      'with-rspec',
      {
        Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\ngem "cucumber-rails"\ngem "rspec-rails"\n`,
        'spec/models/order_spec.rb': 'RSpec.describe "Order" do end\n',
      },
      4,
    ],
    [
      'without-rspec',
      {
        Gemfile: `${railsBase.Gemfile}gem "minitest-junit"\ngem "cucumber-rails"\n`,
      },
      3,
    ],
  ] as const) {
    const files: Record<string, string> = {
      ...railsBase,
      ...extraFiles,
      'test/system/checkout_test.rb': 'class CheckoutTest < ApplicationSystemTestCase; end\n',
      'features/login.feature': 'Feature: Login\n',
    };
    const msg = commands(project(files));
    assert.equal(typeof msg, 'string', label);
    const baseLine = /(?<=`)temrax init [^`]+(?=`)/u.exec(msg as string)?.[0];
    const addLine = /; add (.+?) if you want them verified too\./u.exec(msg as string)?.[1];
    assert.ok(baseLine && addLine, `${label}: ${msg}`);
    const fullArgs = commandWords(`${baseLine} ${addLine}`)!.slice(2);
    const repo = initProject(t, files);
    const res = await repo.init(...fullArgs);
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    const config = JSON.parse(readFileSync(join(repo.folder, 'temrax.config.json'), 'utf8'));
    assert.equal(config.evidence.stack.commands.length, expectedCount, label);
    if (label === 'with-rspec') {
      assert.deepEqual(
        config.evidence.stack.commands.map((c: { format: string }) => c.format),
        ['rspec-json', 'junit-xml', 'junit-xml', 'junit-xml'],
      );
    }
  }
});

test('V1.362: tracked .rspec filters passed via --options .rspec are named in notRun, non-filter options stay quiet', () => {
  const base = {
    Gemfile: 'source "https://rubygems.org"\ngem "rspec"\n',
    'spec/unit_spec.rb': 'RSpec.describe "unit" do end\n',
    'spec/integration/api_spec.rb': 'RSpec.describe "api", :integration do end\n',
  };

  // Named: tag filter in tracked .rspec.
  const tagFiltered = commands(
    project({ ...base, '.rspec': '--require spec_helper\n--tag ~integration\n' }),
  );
  assert.ok(typeof tagFiltered !== 'string', String(tagFiltered));
  assert.deepEqual(tagFiltered.notRun, [
    {
      folder: '.',
      file: '.rspec',
      reason: 'filters tests through .rspec (--tag ~integration)',
    },
  ]);

  // Named: exclude-pattern and pattern options in tracked .rspec emit one line per filter switch.
  const patternFiltered = commands(
    project({
      ...base,
      '.rspec':
        '--exclude-pattern "spec/integration/**/*_spec.rb"\n--pattern "spec/unit/**/*_spec.rb"\n',
    }),
  );
  assert.ok(typeof patternFiltered !== 'string', String(patternFiltered));
  assert.deepEqual(patternFiltered.notRun, [
    {
      folder: '.',
      file: '.rspec',
      reason: 'filters tests through .rspec (--exclude-pattern spec/integration/**/*_spec.rb)',
    },
    {
      folder: '.',
      file: '.rspec',
      reason: 'filters tests through .rspec (--pattern spec/unit/**/*_spec.rb)',
    },
  ]);

  // Named: short flags (-t, -P) beside unrelated switches emit one line per filter switch.
  const shortFlags = commands(
    project({
      ...base,
      '.rspec': '--profile\n-t ~slow\n-P spec/unit/**/*_spec.rb\n',
    }),
  );
  assert.ok(typeof shortFlags !== 'string', String(shortFlags));
  assert.deepEqual(shortFlags.notRun, [
    {
      folder: '.',
      file: '.rspec',
      reason: 'filters tests through .rspec (-t ~slow)',
    },
    {
      folder: '.',
      file: '.rspec',
      reason: 'filters tests through .rspec (-P spec/unit/**/*_spec.rb)',
    },
  ]);

  // Twin (nothing to name): unrelated switches and comments only.
  const nonFilterOnly = commands(
    project({
      ...base,
      '.rspec': [
        '--require spec_helper',
        '--color',
        '--format documentation',
        '--order random',
        '--profile',
        '# --tag ~integration',
      ].join('\n'),
    }),
  );
  assert.ok(typeof nonFilterOnly !== 'string', String(nonFilterOnly));
  assert.equal(nonFilterOnly.notRun, undefined);

  // Twin (nothing to name): no tracked .rspec file.
  const withoutDotRspec = commands(project(base));
  assert.ok(typeof withoutDotRspec !== 'string', String(withoutDotRspec));
  assert.equal(withoutDotRspec.notRun, undefined);
});
