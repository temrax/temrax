// Ruby (`docs/technologies/ruby.md`): Bundler projects tested with RSpec using RSpec's built-in
// JSON formatter (`rspec-json`). Minitest is recognised strictly from tracked test files (never
// from Gemfile/Gemfile.lock, because Rails/ActiveSupport depends on minitest even in RSpec-only
// projects) and cut openly because Minitest writes no structured report without an extra gem.
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Ruby';
export const markers = ['Gemfile', '.rspec'];

const vendorPath = /(?:^|\/)vendor\//u;
const rspecFile = /(?:^|\/)spec\/.*_spec\.rb$/u;
const anySpecFile = /(?:^|\/)[^/]+_spec\.rb$/u;
const minitestFile = /(?:^|\/)tests?\/(?:.*\/)?(?:[^/]+_test|test_[^/]+)\.rb$/u;

const rspecExample =
  '--test-command "bundle exec rspec --format json --out {reports}/rspec.json" --test-format rspec-json --test-reports "{reports}/rspec.json"';
const minitestHint =
  'Minitest writes no structured test report by itself. Either add a JUnit reporter gem (such as minitest-junit or minitest-reporters) and pass --test-command and --test-reports, or run the suite with RSpec.';

export function commands({ paths }: PresetProject): PresetAnswer {
  const ownPaths = paths.filter((path) => !vendorPath.test(path));
  const tracked = new Set(ownPaths);
  const hasRspec = ownPaths.some((path) => rspecFile.test(path));
  const hasMinitest = ownPaths.some((path) => minitestFile.test(path));

  if (hasRspec && hasMinitest)
    return `Found both RSpec (spec/**/*_spec.rb) and Minitest (test/**/*_test.rb) test files. ${minitestHint} To run both suites, configure each explicitly with --test-command and --test-reports.`;

  if (hasMinitest) return minitestHint;

  if (!hasRspec) {
    const straySpec = ownPaths.find((path) => anySpecFile.test(path));
    if (straySpec !== undefined)
      return `Found RSpec specs outside spec/ (${straySpec}). Name its test command directly, for example ${rspecExample}.`;
    // A Ruby folder without specs (such as an iOS CocoaPods Gemfile) stops nobody else.
    return { commands: [], environment: [] };
  }

  if (!tracked.has('Gemfile'))
    return `Found RSpec specs without a Gemfile. Name its test command directly, for example ${rspecExample}.`;

  const command: PresetCommand = {
    name: 'rspec',
    tool: 'bundle',
    args: [
      'exec',
      'rspec',
      ...(tracked.has('.rspec') ? ['--options', '.rspec'] : []),
      '--format',
      'json',
      '--out',
      '{reports}/rspec.json',
    ],
    format: 'rspec-json',
    reports: [{ files: '{reports}/rspec.json' }],
  };

  return {
    commands: [command],
    environment: ['BUNDLE_PATH', 'BUNDLE_USER_CONFIG', 'GEM_HOME', 'GEM_PATH'],
  };
}
