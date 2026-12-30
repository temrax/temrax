# Ruby (RSpec, Bundler and Minitest)

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus Ruby and Bundler (`bundle`, matching your project's Gemfile) on `PATH` outside the checkout with gems installed (`bundle install`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

Temrax runs Ruby projects managed with Bundler that test with RSpec (via `--format json --out`,
requiring no extra gem such as `rspec_junit_formatter`). For Rails projects, `temrax init` also
configures the default Minitest suite automatically when Bundler declares `minitest-junit`. Other
Minitest setups write no structured report by themselves and work with a JUnit reporter gem and
`--test-command` / `--test-reports`.

## Setup

Run `temrax init` in the repository root. For a tracked `Gemfile` (or `gems.rb`) with RSpec and
specs under `spec/**/*_spec.rb`, Temrax writes:

- `bundle exec rspec --format json --out {reports}/rspec.json` (format `rspec-json`)
- When Git tracks `.rspec`, `temrax init` adds `--options .rspec` so personal `~/.rspec` or
  `.rspec-local` files (for example tag filters or `--only-failures`) cannot thin out the run.
- Environment pass-through: `BUNDLE_PATH`, `BUNDLE_USER_CONFIG`, `GEM_HOME`, `GEM_PATH`.

### Rails Minitest

Temrax looks for `rails` or `railties`, a tracked `bin/rails` or `config/application.rb`, and
default tests matching `test/**/*_test.rb` outside `system/`, `dummy/` and `fixtures/`. With
`minitest-junit` in the bundle or lockfile, it writes the following command (format `junit-xml`),
alongside RSpec if present.

```sh
bundle exec rails test --junit --junit-filename={reports}/minitest.xml
```

If the reporter is missing, add `minitest-junit` to the Gemfile and rerun `temrax init`. Rails runs
`test/system/` separately with `bundle exec rails test:system`. Temrax lists that suite under
`notRun` beside default tests. If a Rails project has default tests alongside Minitest files
outside that default layout (for example `test/test_*.rb` or tests under `test/dummy/`),
`temrax init` refuses instead of silently skipping them. For system tests alone, other non-default
suites, or Minitest outside Rails, supply a JUnit-producing command with `--test-command` and
`--test-reports`.

## Discovery limits

- **Rails, ActiveSupport, and helpers under `spec/`:** Helper files inside `spec/` (such as
  `spec/spec_support/test_keys.rb`) never count as Minitest. ActiveSupport often pulls in
  `minitest`, so that gem alone in the lockfile does not establish a suite. When the project
  declares Minitest or its reporter, Temrax also checks for files outside `spec/` that require
  Minitest or subclass its test classes.
- **Undeclared RSpec (`Minitest::Spec` guard):** When `.rspec` is absent and none of `Gemfile`,
  `gems.rb`, `Gemfile.lock`, `gems.locked`, or `*.gemspec` declares `rspec`, `temrax init` refuses
  so `Minitest::Spec` files under `spec/` are not mistaken for RSpec.
- **Coexisting `test-unit` suites and custom `Rakefile` test patterns:** When `test-unit` files
  (under `test/unit/`, or under `test/` explicitly requiring `test/unit` or subclassing
  `Test::Unit::TestCase`, including `*_test.rb` and `test_*.rb` names) or a `Rakefile`,
  `rakelib/**/*.rake`, or `lib/tasks/**/*.rake` configuring a custom test pattern (`.pattern`,
  `.test_files`, `.rspec_opts`) stand beside RSpec, `temrax init` configures RSpec and reports what
  plain `bundle exec rspec` does not run under `notRun` (and stops if neither RSpec nor automatic
  Rails Minitest is available). Files under `test/` named `*_test.rb` or `test_*.rb` without
  explicit `test-unit` evidence (or requiring `minitest`) count as Minitest.
- **Cucumber features, specs outside `spec/`, or missing `Gemfile`:** `temrax init` refuses with
  the discovered path and shows how to configure `--test-command` and `--test-reports` instead of
  silently skipping those tests.
- **Ruby folder without tests:** A `Gemfile` folder with no spec, Minitest, or Cucumber files (for
  example a CocoaPods or Fastlane `Gemfile` in a mixed repository) does not block other projects in
  the repository.
- **Ignored folders and config filters:** Folders holding dependencies, examples, or test data
  (`vendor/`, `third_party/`, `fixtures/`, `examples/`, `samples/`, `docs/`, `testdata/`) are
  skipped when looking for Ruby test files. When setup passes a tracked `.rspec` file, `temrax init`
  names recognized `--tag`, `--pattern`, and `--exclude-pattern` filters there under `notRun`;
  other RSpec configuration can still leave specs out silently (see
  [Known gaps](../delivery/gaps.md)).

## Before delivery

- Install locked gems before running `temrax deliver` (`bundle install`).
- Keep `vendor/` (or `vendor/bundle/` when nothing else lives directly in `vendor/`) and `.bundle/`
  in `.gitignore`. Any files or ignore files placed directly in `vendor/` beside `vendor/bundle/`
  still trigger `dirty_tree` unless ignored.
- If `spec/spec_helper.rb` enables `config.example_status_persistence_file_path` (commonly
  `spec/examples.txt`), add that file to `.gitignore` so RSpec runs do not leave an untracked file
  in the checkout.

## What counts (`rspec-json`)

- Assertion failures, runtime errors, `before(:all)` hook failures, and fixed `pending` examples
  (which RSpec marks `failed` with exit 1) mark the run failed (`red_evidence`).
- **Syntax and load errors:** When one spec file fails to parse or load, RSpec can still record
  earlier examples as `passed` with `failure_count: 0` while setting
  `errors_outside_of_examples_count > 0`. The `rspec-json` reader adds a failed case whenever
  `errors_outside_of_examples_count > 0`, so syntax and load errors never look green.
- **Contradicting counts:** If `summary.example_count`, `summary.failure_count`, or
  `summary.pending_count` disagrees with `examples`, the report is refused as unreadable.
- **Empty or all-pending suites:** Zero examples and suites where every example is `pending` or
  `skip` (`xit`) produce zero passed cases and block the run (`no_results`), never green.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`:
`File.open(ENV["TEMRAX_PROOF"], "a:UTF-8") { |f| f.write("balance-after=#{x}\n") } if ENV["TEMRAX_PROOF"]`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
