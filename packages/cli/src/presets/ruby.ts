// Ruby (`docs/technologies/ruby.md`): Bundler projects tested with RSpec using RSpec's built-in
// JSON formatter (`rspec-json`). Helper files inside `spec/` are never Minitest; Minitest counts
// only from a `test/` folder with tests or from declaring the minitest gem in the Gemfile beside a
// file outside `spec/` that requires it, and is cut openly because Minitest writes no structured
// report without an extra gem. Any discovered Cucumber feature, Minitest suite, or spec outside
// root `spec/` is refused with its path rather than passed over in silence.
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Ruby';
export const markers = ['Gemfile', 'gems.rb', '.rspec', '*.gemspec'];

const ignoredPath = /(?:^|\/)(?:vendor|third_party|fixtures|examples?|samples?|docs|testdata)\//u;
const insideSpec = /^spec\//u;
const rootRspecFile = /^spec\/.*_spec\.rb$/u;
const anySpecFile = /(?:^|\/)[^/]+_spec\.rb$/u;
const minitestTestDirFile = /(?:^|\/)test\/(?:.*\/)?(?:[^/]+_test|test_(?!helper\.rb$)[^/]+)\.rb$/u;
const minitestRequire = /\brequire\s*(?:\(\s*)?['"]minitest(?:\/[^'"]*)?['"]/u;
const minitestGemMention = /\bminitest\b/iu;
const cucumberFile = /(?:^|\/)features\/.*\.feature$/u;

const rspecExample =
  '--test-command "bundle exec rspec --format json --out {reports}/rspec.json" --test-format rspec-json --test-reports "{reports}/rspec.json"';
const minitestHint =
  'Minitest writes no structured test report by itself. Either add a JUnit reporter gem (such as minitest-junit or minitest-reporters) and pass --test-command and --test-reports, or run the suite with RSpec.';

const rootGemspec = /^[^/]+\.gemspec$/u;
const rspecMention = /\brspec\b/iu;

function declaresRspec(paths: readonly string[], read: PresetProject['read']): boolean {
  const candidates = paths.filter(
    (path) =>
      path === 'Gemfile' ||
      path === 'gems.rb' ||
      path === 'Gemfile.lock' ||
      path === 'gems.locked' ||
      rootGemspec.test(path),
  );
  let readAny = false;
  for (const path of candidates) {
    const text = read(path);
    if (text === null) continue;
    readAny = true;
    if (rspecMention.test(text)) return true;
  }
  return !readAny;
}

function declaresMinitestInGemfile(paths: readonly string[], read: PresetProject['read']): boolean {
  for (const path of paths) {
    if (path !== 'Gemfile' && path !== 'gems.rb' && !rootGemspec.test(path)) continue;
    const text = read(path);
    if (text !== null && minitestGemMention.test(text)) return true;
  }
  return false;
}

function hasMinitestSuite(paths: readonly string[], read: PresetProject['read']): boolean {
  const outsideSpec = paths.filter((path) => !insideSpec.test(path));
  if (outsideSpec.some((path) => minitestTestDirFile.test(path))) return true;
  if (!declaresMinitestInGemfile(paths, read)) return false;
  return outsideSpec.some((path) => {
    if (!path.endsWith('.rb')) return false;
    const text = read(path);
    return text !== null && minitestRequire.test(text);
  });
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const ownPaths = paths.filter((path) => !ignoredPath.test(path));
  const tracked = new Set(ownPaths);
  const cucumber = ownPaths.find((path) => cucumberFile.test(path));
  if (cucumber !== undefined)
    return `Found Cucumber features (${cucumber}), which RSpec does not run. Configure its test command explicitly with --test-command and --test-reports.`;

  const hasRspec = ownPaths.some((path) => rootRspecFile.test(path));
  const hasMinitest = hasMinitestSuite(ownPaths, read);

  if (hasRspec && hasMinitest)
    return `Found both RSpec (spec/**/*_spec.rb) and Minitest test files. ${minitestHint} To run both suites, configure each explicitly with --test-command and --test-reports.`;

  if (hasMinitest) return minitestHint;

  const nestedSpec = ownPaths.find((path) => anySpecFile.test(path) && !rootRspecFile.test(path));
  if (nestedSpec !== undefined)
    return `Found RSpec specs outside spec/ (${nestedSpec}). Name its test command directly, for example ${rspecExample}.`;

  // A Ruby folder without specs (such as an iOS CocoaPods Gemfile) stops nobody else.
  if (!hasRspec) return { commands: [], environment: [] };

  if (!tracked.has('Gemfile') && !tracked.has('gems.rb'))
    return `Found RSpec specs without a Gemfile. Name its test command directly, for example ${rspecExample}.`;

  if (!tracked.has('.rspec') && !declaresRspec(ownPaths, read)) {
    const manifest = tracked.has('Gemfile') ? 'Gemfile' : 'gems.rb';
    return `Found spec/**/*_spec.rb files, but ${manifest} does not declare RSpec (for Minitest::Spec, ${minitestHint}). Otherwise name the test command directly, for example ${rspecExample}.`;
  }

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
