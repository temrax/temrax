// Ruby (`docs/technologies/ruby.md`): Bundler projects tested with RSpec using RSpec's built-in
// JSON formatter (`rspec-json`). Helper files inside `spec/` are never Minitest; Minitest counts
// only from a `test/` folder with Minitest test files or from declaring the minitest gem in the
// Gemfile beside a file outside `spec/` that requires it. Rails can report its default suite
// through minitest-junit. Other Minitest layouts need an explicit command.
import { posix } from 'node:path';
import { shellWord } from '../shell-word.ts';
import {
  filteredTestsNotRun,
  type NotRun,
  type PresetAnswer,
  type PresetCommand,
  type PresetProject,
} from './types.ts';

export const title = 'Ruby';
export const markers = ['Gemfile', 'gems.rb', '.rspec', '*.gemspec'];

const ignoredPath = /(?:^|\/)(?:vendor|third_party|fixtures|examples?|samples?|docs|testdata)\//u;
const insideSpec = /^spec\//u;
const rootRspecFile = /^spec\/.*_spec\.rb$/u;
const anySpecFile = /(?:^|\/)[^/]+_spec\.rb$/u;
const minitestTestDirFile = /(?:^|\/)test\/(?:.*\/)?(?:[^/]+_test|test_(?!helper\.rb$)[^/]+)\.rb$/u;
const railsDefaultTestFile = /^test\/(?!(?:system|dummy|fixtures)\/)(?:.*\/)?[^/]+_test\.rb$/u;
const railsSystemTestFile = /^test\/system\/(?:.*\/)?[^/]+_test\.rb$/u;
const minitestContent =
  /^[ \t]*(?:require\s*(?:\(\s*)?['"]minitest(?:\/[^'"]*)?['"]|class\s+[\w:]+\s*<\s*(?:::)?Mini[tT]est::(?:Test|Spec|Unit::TestCase)\b)/mu;
const testUnitDirFile = /^(?:.+\/)?test\/unit\/(?!.*helper\.rb$)[^/]+\.rb$/u;
const testDirRbFile = /(?:^|\/)test\/(?:.*\/)?(?!.*helper\.rb$)[^/]+\.rb$/u;
const testUnitContent =
  /^[ \t]*(?:require\s*(?:\(\s*)?['"]test[/-]unit(?:\/[^'"]*)?['"]|class\s+[\w:]+\s*<\s*(?:::)?Test::Unit::TestCase\b)/mu;
const rakeTaskFile = /^(?:Rakefile|(?:rakelib|lib\/tasks)\/.*\.rake)$/u;
const rakeTestTask = /\b(?:RSpec::Core::RakeTask|Rake::TestTask)\b/u;
const rakeCustomPattern = /\.(?:pattern|test_files|rspec_opts)\s*(?:=|<<)/u;
const cucumberFile = /(?:^|\/)features\/.*\.feature$/u;

const rspecExample =
  '--test-command "bundle exec rspec --format json --out {reports}/rspec.json" --test-format rspec-json --test-reports "{reports}/rspec.json"';

const minitestReport = '--junit --junit-filename={reports}/minitest.xml';
const rubyEnvironment = ['BUNDLE_PATH', 'BUNDLE_USER_CONFIG', 'GEM_HOME', 'GEM_PATH'] as const;
const railsMinitestArgs = [
  'exec',
  'rails',
  'test',
  '--junit',
  '--junit-filename={reports}/minitest.xml',
] as const;
const railsMinitestOptions = `--test-command "bundle exec rails test ${minitestReport}" --test-reports "{reports}/minitest.xml"`;
const railsSystemReport = '--junit --junit-filename={reports}/minitest-system.xml';
const railsSystemMinitestOptions = `--test-command "bundle exec rails test:system ${railsSystemReport}" --test-reports "{reports}/minitest-system.xml"`;
/** Cucumber writes one JUnit file for each feature without another gem. */
const cucumberOptions =
  '--test-command "bundle exec cucumber --format junit --out {reports}/cucumber" --test-reports "{reports}/cucumber/*.xml"';

const rootGemspec = /^[^/]+\.gemspec$/u;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Removes Ruby `=begin` ... `=end` multi-line block comments (column 0 lexical form). */
function stripRubyBlockComments(text: string): string {
  const lines = text.split(/\r?\n/u);
  const kept: string[] = [];
  let inBlock = false;
  for (const line of lines) {
    if (!inBlock && /^=begin(?:\s|$)/u.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (/^=end(?:\s|$)/u.test(line)) inBlock = false;
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/** Match the gem name itself, never a comment, option or similarly named gem. */
function declaresGem(
  paths: readonly string[],
  read: PresetProject['read'],
  ...names: string[]
): boolean {
  const escaped = `(?:${names.map(escapeRegex).join('|')})`;
  const manifestDecl = new RegExp(
    `^[ \\t]*(?:gem|\\w+\\.add(?:_development|_runtime)?_dependency)(?:[ \\t]*\\(\\s*|[ \\t]+)['"]${escaped}['"]`,
    'mu',
  );
  const lockDecl = new RegExp(`^[ \\t]+${escaped}(?:\\s*\\(|\\s*$)`, 'mu');
  for (const path of paths) {
    if (path === 'Gemfile' || path === 'gems.rb' || rootGemspec.test(path)) {
      const text = read(path);
      if (text !== null && manifestDecl.test(stripRubyBlockComments(text))) return true;
    } else if (path === 'Gemfile.lock' || path === 'gems.locked') {
      const text = read(path);
      if (text !== null && lockDecl.test(text)) return true;
    }
  }
  return false;
}

function isRailsProject(
  paths: readonly string[],
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
): boolean {
  if (!tracked.has('Gemfile') && !tracked.has('gems.rb')) return false;
  if (!tracked.has('bin/rails') && !tracked.has('config/application.rb')) return false;
  return declaresGem(paths, read, 'rails', 'railties');
}

function declaresMinitestInGemfile(paths: readonly string[], read: PresetProject['read']): boolean {
  // ActiveSupport alone can put minitest in the lockfile.
  const manifests = paths.filter(
    (path) => path === 'Gemfile' || path === 'gems.rb' || rootGemspec.test(path),
  );
  return declaresGem(manifests, read, 'minitest', 'minitest-reporters');
}

/** Whether a Ruby test file under `test/` explicitly identifies itself as `test-unit` (not Minitest). */
function isExplicitTestUnitFile(path: string, read: PresetProject['read']): boolean {
  if (insideSpec.test(path) || !testDirRbFile.test(path) || /(?:^|\/)support\//u.test(path))
    return false;
  const text = stripRubyBlockComments(read(path) ?? '');
  return testUnitContent.test(text) && !minitestContent.test(text);
}

/** Every file of a Minitest suite outside `spec/`. */
function minitestFiles(
  paths: readonly string[],
  read: PresetProject['read'],
  hasMinitestJunit: boolean,
): readonly string[] {
  const outsideSpec = paths.filter((path) => !insideSpec.test(path));
  const named = outsideSpec.filter(
    (path) => minitestTestDirFile.test(path) && !isExplicitTestUnitFile(path, read),
  );
  if (!hasMinitestJunit && !declaresMinitestInGemfile(paths, read)) return named;
  const explicit = outsideSpec.filter(
    (path) =>
      path.endsWith('.rb') &&
      !minitestTestDirFile.test(path) &&
      !/(?:^|\/)test\/(?:test_helper\.rb$|support\/)/u.test(path) &&
      minitestContent.test(stripRubyBlockComments(read(path) ?? '')),
  );
  return [...named, ...explicit];
}

interface RailsMinitestLayout {
  readonly defaultTests: readonly string[];
  readonly systemTests: readonly string[];
  readonly outsideDefault: readonly string[];
}

function railsMinitestLayout(all: readonly string[]): RailsMinitestLayout {
  const defaultTests: string[] = [];
  const systemTests: string[] = [];
  const outsideDefault: string[] = [];
  for (const file of all) {
    if (railsDefaultTestFile.test(file)) defaultTests.push(file);
    else if (railsSystemTestFile.test(file)) systemTests.push(file);
    else outsideDefault.push(file);
  }
  return { defaultTests, systemTests, outsideDefault };
}

const rakeTestTaskCall = /\bRake::TestTask\.new\b[ \t]*/gu;

/** Only an omitted argument means "test". Keep unknown tasks in the count. */
function rakeTaskName(afterNew: string): string | null {
  const parenthesized = afterNew.startsWith('(');
  const argument = parenthesized ? afterNew.slice(1).trimStart() : afterNew;
  const literal = /^(?:(['"])(\w[\w:-]*)\1|:(\w+))/u.exec(argument);
  const rest = argument.slice(literal?.[0].length ?? 0);
  const end = parenthesized ? /^\s*\)/u : /^[ \t]*(?:do\b|\{|#|;|\r?\n|$)/u;
  if (!end.test(rest)) return null;
  return literal?.[2] ?? literal?.[3] ?? 'test';
}

/** Removes Ruby `=begin` ... `=end` blocks and `#` comments outside quoted strings. */
function stripRubyComments(text: string): string {
  return stripRubyBlockComments(text)
    .split(/\r?\n/u)
    .map((line) => {
      let quote: "'" | '"' | null = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (quote !== null) {
          if (ch === '\\') {
            i += 1;
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') quote = ch;
        else if (ch === '#') return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

function rakeTestTasks(text: string): readonly (string | null)[] {
  const code = stripRubyComments(text);
  return [...code.matchAll(rakeTestTaskCall)].map((match) =>
    rakeTaskName(match.input.slice(match.index + match[0].length)),
  );
}

interface MinitestChoice {
  readonly options: string;
  readonly folder?: string;
}

/** The options of `temrax init` for a Minitest suite, or `null` when no single command starts it. */
function minitestOptions(
  paths: readonly string[],
  read: PresetProject['read'],
  railsLayout: RailsMinitestLayout | null,
  minitest: string,
): MinitestChoice | null {
  if (railsLayout !== null && railsLayout.outsideDefault.length === 0) {
    if (railsLayout.defaultTests.length > 0) return { options: railsMinitestOptions };
    if (railsLayout.systemTests.length > 0) return { options: railsSystemMinitestOptions };
  }
  const tasks = paths
    .filter((path) => rakeTaskFile.test(path))
    .flatMap((path) => rakeTestTasks(read(path) ?? ''));
  if (tasks.length === 1 && tasks[0] !== null)
    return {
      options: `--test-command "bundle exec rake ${tasks[0]} 'TESTOPTS=${minitestReport}'" --test-reports "{reports}/minitest.xml"`,
    };
  if (tasks.length > 0) return null;
  const tracked = new Set(paths);
  let dir = posix.dirname(minitest);
  while (dir !== '.' && dir !== '') {
    const safeDir = shellWord(dir);
    if (safeDir !== null && tracked.has(`${dir}/bin/rails`))
      return { options: railsMinitestOptions, folder: safeDir };
    if (safeDir !== null && tracked.has(`${dir}/Rakefile`)) {
      const subTasks = rakeTestTasks(read(`${dir}/Rakefile`) ?? '');
      if (subTasks.length === 1 && subTasks[0] !== null)
        return {
          options: `--test-command "bundle exec rake ${subTasks[0]} 'TESTOPTS=${minitestReport}'" --test-reports "{reports}/minitest.xml"`,
          folder: safeDir,
        };
      return null;
    }
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** Why the suites beside RSpec stop setup, with the line that runs every suite of the folder. */
function otherSuites(
  paths: readonly string[],
  read: PresetProject['read'],
  hasRspec: boolean,
  minitest: string | undefined,
  railsLayout: RailsMinitestLayout | null,
  hasMinitestJunit: boolean,
  autoRailsMinitest: boolean,
): string | null {
  const cucumber = paths.find((path) => cucumberFile.test(path));
  const blockedMinitest = autoRailsMinitest ? undefined : minitest;
  const suites = [
    ...(cucumber === undefined ? [] : [`Cucumber features (${cucumber})`]),
    ...(blockedMinitest === undefined ? [] : [`Minitest tests (${blockedMinitest})`]),
  ].join(' and ');
  if (suites === '') return null;
  const found = hasRspec
    ? `Found both RSpec specs and ${suites}, which RSpec does not run.`
    : `Found ${suites}.`;
  const railsRunnableDefault =
    railsLayout !== null &&
    railsLayout.defaultTests.length > 0 &&
    railsLayout.outsideDefault.length === 0;
  const railsSystemOnly =
    railsLayout !== null &&
    railsLayout.defaultTests.length === 0 &&
    railsLayout.systemTests.length > 0 &&
    railsLayout.outsideDefault.length === 0;
  const gem =
    blockedMinitest === undefined
      ? ''
      : railsSystemOnly
        ? hasMinitestJunit
          ? ' Default "bundle exec rails test" does not run Rails system tests.'
          : ' Minitest writes no report by itself: add the gem minitest-junit to the Gemfile. Default "bundle exec rails test" does not run Rails system tests.'
        : railsRunnableDefault
          ? ' Minitest writes no report by itself: add the gem minitest-junit to the Gemfile and run temrax init again, or pass the test command directly.'
          : ' Minitest writes no report by itself: for Minitest 5 add the gem minitest-junit to the Gemfile.';
  const started =
    minitest === undefined ? null : minitestOptions(paths, read, railsLayout, minitest);
  if (minitest !== undefined && started === null)
    return `${found}${gem} Then name the command that starts the tests, with ${minitestReport} at its end, with --test-command, and {reports}/minitest.xml with --test-reports.`;
  const excludedSystemNote =
    railsRunnableDefault && railsLayout.systemTests.length > 0
      ? ` Note that default "bundle exec rails test" excludes Rails system tests (${railsLayout.systemTests[0]}); add ${railsSystemMinitestOptions}${hasRspec ? ' --test-format junit-xml' : ''} if you want them verified too.`
      : '';
  const options = [
    ...(hasRspec ? [{ options: rspecExample, folder: '.' }] : []),
    ...(cucumber === undefined ? [] : [{ options: cucumberOptions, folder: '.' }]),
    ...(started === null ? [] : [{ options: started.options, folder: started.folder ?? '.' }]),
  ];
  // Formats count for each command once one of them is named.
  const formats = hasRspec ? ['rspec-json', ...options.slice(1).map(() => 'junit-xml')] : [];
  const folders = options.some((entry) => entry.folder !== '.')
    ? options.map((entry) => `--test-folder ${entry.folder}`)
    : [];
  const line = [
    ...options.map((entry) => entry.options.replace(' --test-format rspec-json', '')),
    ...formats.map((format) => `--test-format ${format}`),
    ...folders,
  ].join(' ');
  return `${found}${gem} Run \`temrax init ${line}\`, with --test-folder for a folder below the repository root.${excludedSystemNote}`;
}

function findTestUnitNotRun(
  paths: readonly string[],
  read: PresetProject['read'],
  hasRspec: boolean,
): readonly NotRun[] {
  const entries: NotRun[] = [];
  const seenFolders = new Set<string>();
  for (const path of paths) {
    if (insideSpec.test(path)) continue;
    const explicitTestUnit = isExplicitTestUnitFile(path, read);
    if (minitestTestDirFile.test(path) && !explicitTestUnit) continue;
    const isTestUnitFile = explicitTestUnit || testUnitDirFile.test(path);
    if (!isTestUnitFile) continue;
    const folder = posix.dirname(path);
    if (seenFolders.has(folder)) continue;
    seenFolders.add(folder);
    entries.push({
      folder,
      file: path,
      reason: hasRspec
        ? 'has test-unit tests that RSpec does not run'
        : 'has test-unit tests that Temrax does not configure automatically',
    });
  }
  return entries;
}

function findRakeCustomPatternNotRun(
  paths: readonly string[],
  read: PresetProject['read'],
): readonly NotRun[] {
  const entries: NotRun[] = [];
  for (const path of paths) {
    if (!rakeTaskFile.test(path)) continue;
    const text = read(path);
    if (text === null) continue;
    if (!rakeTestTask.test(text) || !rakeCustomPattern.test(text)) continue;
    entries.push({
      folder: '.',
      file: path,
      reason:
        'configures a custom Rake test task pattern that plain bundle exec rspec does not follow',
    });
  }
  return entries;
}

const rspecValueOption = new Set([
  '-r',
  '--require',
  '-I',
  '-f',
  '--format',
  '-o',
  '--out',
  '--order',
  '--seed',
  '-O',
  '--options',
  '--deprecation-out',
  '--example-status-persistence-file-path',
  '--failure-exit-code',
  '--error-exit-code',
]);

function splitRspecOptionLine(line: string): readonly string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      if (quote === '"' && ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      else current += ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      inToken = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === '#' && !inToken) {
      break;
    } else if (/\s/u.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

const formatFilterArg = (value: string) =>
  value === '' || /\s/u.test(value) ? JSON.stringify(value) : value;

/** Test-selection options inside a tracked `.rspec` file that Temrax passes via `--options .rspec`. */
function rspecOptionFilters(text: string): readonly string[] {
  const tokens = text.split(/\r?\n/u).flatMap((line) => splitRspecOptionLine(line));
  const filters: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (rspecValueOption.has(token)) {
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (token === '--only-failures' || token === '--next-failure') {
      filters.push(token);
      continue;
    }
    if (
      token === '-t' ||
      token === '--tag' ||
      token === '-e' ||
      token === '--example' ||
      token === '--exclude-pattern' ||
      token === '-P' ||
      token === '--pattern'
    ) {
      const value = tokens[i + 1];
      if (value !== undefined) {
        filters.push(`${token} ${formatFilterArg(value)}`);
        i += 1;
      } else {
        filters.push(token);
      }
      continue;
    }
    if (
      token.startsWith('--tag=') ||
      token.startsWith('--example=') ||
      token.startsWith('--exclude-pattern=') ||
      token.startsWith('--pattern=') ||
      (token.length > 2 &&
        (token.startsWith('-t') || token.startsWith('-e') || token.startsWith('-P')))
    ) {
      filters.push(token);
      continue;
    }
    if (token === '--default-path' || token.startsWith('--default-path=')) {
      const value =
        token === '--default-path' ? tokens[i + 1] : token.slice('--default-path='.length);
      if (token === '--default-path' && value !== undefined) i += 1;
      const trimmed = (value ?? '').trim();
      const normalized =
        trimmed === '' ? '' : posix.normalize(trimmed.replaceAll('\\', '/')).replace(/\/+$/u, '');
      if (normalized !== '' && normalized !== 'spec') {
        filters.push(`--default-path ${formatFilterArg(value!)}`);
      }
    }
  }
  return filters;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const ownPaths = paths.filter((path) => !ignoredPath.test(path));
  const tracked = new Set(ownPaths);
  const specCount = ownPaths.filter((path) => rootRspecFile.test(path)).length;
  const hasRspec = specCount > 0;
  const isRails = isRailsProject(ownPaths, tracked, read);
  const hasMinitestJunit = declaresGem(ownPaths, read, 'minitest-junit');
  const minitest = minitestFiles(ownPaths, read, hasMinitestJunit);
  const railsLayout = isRails ? railsMinitestLayout(minitest) : null;
  if (
    railsLayout !== null &&
    railsLayout.defaultTests.length > 0 &&
    railsLayout.outsideDefault.length > 0
  )
    return `Rails skips Minitest tests in ${railsLayout.outsideDefault[0]}, so name the full suite with --test-command and --test-reports.`;
  const railsRunnable = railsLayout !== null && railsLayout.defaultTests.length > 0;
  const autoRailsMinitest = railsRunnable && hasMinitestJunit;
  const others = otherSuites(
    ownPaths,
    read,
    hasRspec,
    minitest[0],
    railsLayout,
    hasMinitestJunit,
    autoRailsMinitest,
  );
  if (others !== null) return others;

  const nestedSpec = ownPaths.find((path) => anySpecFile.test(path) && !rootRspecFile.test(path));
  if (nestedSpec !== undefined)
    return `Found RSpec specs outside spec/ (${nestedSpec}). Name its test command directly, for example ${rspecExample}.`;

  const notRun: NotRun[] = [
    ...(autoRailsMinitest && railsLayout !== null && railsLayout.systemTests.length > 0
      ? [
          {
            folder: 'test/system',
            file: railsLayout.systemTests[0]!,
            reason:
              'has Rails system tests that default bundle exec rails test excludes (run bundle exec rails test:system)',
          },
        ]
      : []),
    ...findTestUnitNotRun(ownPaths, read, hasRspec),
    ...findRakeCustomPatternNotRun(ownPaths, read),
  ];
  const left = notRun.length > 0 ? { notRun } : {};

  // A Ruby folder without specs or Rails Minitest (such as an iOS CocoaPods Gemfile) stops nobody else.
  if (!hasRspec && !autoRailsMinitest) return { commands: [], environment: [], ...left };

  const configured: PresetCommand[] = [];
  if (hasRspec) {
    if (!tracked.has('Gemfile') && !tracked.has('gems.rb'))
      return `Found RSpec specs without a Gemfile. Name its test command directly, for example ${rspecExample}.`;

    if (
      !tracked.has('.rspec') &&
      !declaresGem(ownPaths, read, 'rspec', 'rspec-core', 'rspec-rails')
    ) {
      const manifest = tracked.has('Gemfile') ? 'Gemfile' : 'gems.rb';
      return `${manifest} does not declare RSpec, so name the spec suite with --test-command and --test-reports.`;
    }

    if (tracked.has('.rspec')) {
      const filters = rspecOptionFilters(read('.rspec') ?? '');
      if (filters.length > 0) {
        notRun.push(filteredTestsNotRun('.', '.rspec', `.rspec (${filters.join(', ')})`));
      }
    }

    configured.push({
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
    });
  }

  if (autoRailsMinitest) {
    configured.push({
      name: 'minitest',
      tool: 'bundle',
      args: [...railsMinitestArgs],
      format: 'junit-xml',
      reports: [{ files: '{reports}/minitest.xml' }],
    });
  }

  return {
    commands: configured,
    environment: [...rubyEnvironment],
    testFiles: specCount + (autoRailsMinitest ? railsLayout.defaultTests.length : 0),
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}
