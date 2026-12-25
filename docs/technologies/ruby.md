# Ruby (RSpec, Bundler and Minitest)

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh`) plus Ruby and Bundler on `PATH` outside the checkout with gems installed (`bundle install`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

Temrax runs Ruby projects managed with Bundler that test with RSpec. RSpec writes its own JSON
report with `--format json --out`, so no extra gem such as `rspec_junit_formatter` is required.
Minitest writes no structured report by itself and is not auto-configured; it works with a JUnit
reporter gem and `--test-command` / `--test-reports`.

## Setup

Run `temrax init` in the repository root. When Git tracks a `Gemfile` (or `gems.rb`) and RSpec
specs under `spec/**/*_spec.rb` without a Minitest suite or
Cucumber features (`features/**/*.feature`), `temrax init` writes:

- `bundle exec rspec --format json --out {reports}/rspec.json` (format `rspec-json`)
- When Git tracks `.rspec`, `temrax init` adds `--options .rspec` so personal `~/.rspec` or
  `.rspec-local` files (for example tag filters or `--only-failures`) cannot thin out the run.
- Environment pass-through: `BUNDLE_PATH`, `BUNDLE_USER_CONFIG`, `GEM_HOME`, `GEM_PATH`.

Notes on detection:

- **Rails, ActiveSupport, and helpers under `spec/`:** Helper files inside `spec/` (such as
  `spec/spec_support/test_keys.rb`) are never treated as Minitest, and `Gemfile.lock` never
  triggers Minitest detection because ActiveSupport pulls `minitest` into most Rails lockfiles even
  when the project tests exclusively with RSpec. Minitest counts only from a `test/` folder with
  test files, or when `minitest` is declared in the Gemfile alongside a `.rb` file outside `spec/`
  that requires it.
- **Minitest-only or mixed RSpec + Minitest repositories:** `temrax init` stops early and explains
  that Minitest writes no report on its own. Add a JUnit reporter gem such as `minitest-junit` or
  `minitest-reporters` and pass `--test-command` and `--test-reports` explicitly (or switch to
  RSpec).
- **Coexisting `test-unit` suites and custom `Rakefile` test patterns:** When `test-unit` files
  (under `test/unit/`, or under `test/` explicitly requiring `test/unit` or subclassing
  `Test::Unit::TestCase`, including `*_test.rb` and `test_*.rb` names) or a `Rakefile` / `*.rake`
  configuring a custom test pattern (`.pattern`, `.test_files`, `.rspec_opts`) stand beside RSpec,
  `temrax init` configures RSpec and reports what plain `bundle exec rspec` does not run under
  `notRun` (and stops if no RSpec suite exists). Files under `test/` named `*_test.rb` or
  `test_*.rb` without explicit `test-unit` evidence (or requiring `minitest`) still refuse as
  Minitest.
- **Cucumber features, specs outside `spec/`, or missing `Gemfile`:** `temrax init` refuses with
  the discovered path and shows how to configure `--test-command` and `--test-reports` instead of
  silently skipping those tests.
- **Ruby folder without tests:** A `Gemfile` folder with no spec, Minitest, or Cucumber files (for
  example a CocoaPods or Fastlane `Gemfile` in a mixed repository) does not block other projects in
  the repository.

## Discovery limits

- Folders holding dependencies, examples, or test data (`vendor/`, `third_party/`, `fixtures/`,
  `examples/`, `samples/`, `docs/`, `testdata/`) are skipped when looking for Ruby test files.

## Before delivery

- Install locked gems before running `temrax deliver` (`bundle install`).
- Keep `vendor/` and `.bundle/` in `.gitignore` (ignoring only `vendor/bundle/` leaves `vendor/`
  unignored and triggers `dirty_tree` when installed gems carry their own `.gitignore`).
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
