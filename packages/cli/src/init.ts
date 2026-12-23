import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, delimiter, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import type { PresetAnswer, PresetCommand } from './presets/types.ts';
import type { FoundProject } from './presets/index.ts';
import { gitExecutable } from './settings.ts';
import type { Host } from './host.ts';
import { hostPath, parseOptions, type ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { checkLauncher } from './doctor.ts';
import { checkDefaultBranch, project, installedProgram } from './deliver.ts';
import { procedure, previousProcedures } from './procedure.ts';
import { withDenied } from './claude-settings.ts';
import { skillFiles } from './skills.ts';
import {
  checkCommands,
  checkCommitted,
  COMMAND_OPTIONS,
  lonelyScripts,
  namedCommands,
  ownCommands,
  projectFiles,
  recognizedCommands,
  reportsInCheckout,
  type CommandSetup,
} from './commands/setup.ts';
import { COMMAND_STACK } from './commands/settings.ts';
import { findProjects, notingNotRun, type TestsNotRun } from './presets/index.ts';
import { javascriptExternalNote } from './presets/javascript.ts';
import { nextestProfiles } from './presets/rust.ts';

const configuration = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

const deny = [
  'Read(./.env*)',
  'Read(**/.env*)',
  'Read(**/*.pem)',
  'Read(**/*.key)',
  'Read(**/*.p12)',
  'Read(**/*.pfx)',
  'Read(**/id_rsa*)',
  'Read(**/id_ecdsa*)',
  'Read(**/id_ed25519*)',
  'Read(**/auth.json)',
  'Read(./.local/**)',
  'Read(**/.local/**)',
];

const start = '<!-- temrax:start -->';
const end = '<!-- temrax:end -->';
const block = [start, '', procedure, end].join('\n');
const layouts = (texts: readonly string[]) =>
  texts.flatMap((text) => [[start, text, end].join('\n'), [start, '', text, end].join('\n')]);
const earlier = layouts(previousProcedures);
const known = [...layouts([procedure]), ...earlier];
const lines = (text: string) => text.replaceAll('\r\n', '\n');
const holds = (text: string, blocks: readonly string[]) =>
  blocks.some((layout) => ('\n' + lines(text) + '\n').includes('\n' + layout + '\n'));
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const nodeDefaultSettings = json(configuration);
const pythonDefaultSettings = json({
  ...configuration,
  evidence: { ...configuration.evidence, stack: { adapter: 'python' } },
});

function conflict(name: string, detail?: string): never {
  throw new CliRefusal(
    'init_conflict',
    detail
      ? `cannot install without changing existing content in ${name}: ${detail}`
      : `cannot install without changing existing content in ${name}`,
  );
}

export function procedureState(previous: string) {
  if (!previous.includes(start) && !previous.includes(end)) return 'missing';
  if (
    previous.split(start).length !== 2 ||
    previous.split(end).length !== 2 ||
    !holds(previous, known)
  )
    return 'changed';
  return 'current';
}

function replaceEarlierProcedure(previous: string): string | null {
  const from = previous.indexOf(start);
  const endAt = previous.indexOf(end);
  if (from < 0 || endAt < from) return null;
  const to = endAt + end.length;
  const startsLine = from === 0 || previous[from - 1] === '\n';
  const endsLine =
    to === previous.length ||
    previous[to] === '\n' ||
    (previous[to] === '\r' && previous[to + 1] === '\n');
  if (!startsLine || !endsLine) return null;
  const current = previous.slice(from, to);
  if (!earlier.includes(lines(current))) return null;
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const next = eol === '\r\n' ? block.replaceAll('\n', '\r\n') : block;
  return previous.slice(0, from) + next + previous.slice(to);
}

// Only append to project instructions. A partial or edited block needs a human decision.
function addition(name: string, previous: string | undefined, content: string) {
  if (previous === undefined) return content + '\n';
  if (content === block) {
    const state = procedureState(previous);
    if (state === 'changed') conflict(name, `the Temrax section (${start} ... ${end}) was edited`);
    if (state === 'current') return '';
  } else if (/^@(?:\.\/)?AGENTS\.md$/mu.test(previous)) return '';
  return (previous.length === 0 ? '' : previous.endsWith('\n') ? '\n' : '\n\n') + content + '\n';
}

interface PreparedChange {
  readonly name: string;
  readonly file: string;
  readonly previous: string | undefined;
  readonly stat: Stats | undefined;
  readonly write: string;
  readonly whole: boolean;
}

function checkDestination(root: string, name: string) {
  // A link or a file in place of a folder would lead the new file somewhere else.
  for (let at = name.indexOf('/'); at > 0; at = name.indexOf('/', at + 1)) {
    const folder = lstatSync(join(root, name.slice(0, at)), { throwIfNoEntry: false });
    if (!folder) break;
    if (!folder.isDirectory()) conflict(name.slice(0, at));
  }
  const file = join(root, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) conflict(name);
  const previous = stat ? readFileSync(file, 'utf8') : undefined;
  return { file, stat, previous };
}

function prepare(root: string, name: string, content: string, append = false): PreparedChange {
  const { file, stat, previous } = checkDestination(root, name);
  // Git can check the same file out with other line ends.
  if (!append && previous !== undefined && lines(previous) !== lines(content)) conflict(name);
  const write = append ? addition(name, previous, content) : previous === undefined ? content : '';
  return { name, file, previous, stat, write, whole: false };
}

function prepareProcedure(root: string, name: string): PreparedChange {
  const { file, stat, previous } = checkDestination(root, name);
  if (
    previous !== undefined &&
    procedureState(previous) === 'current' &&
    holds(previous, earlier)
  ) {
    const renewed = replaceEarlierProcedure(previous);
    if (renewed === null) conflict(name, `the Temrax section (${start} ... ${end}) was edited`);
    return { name, file, previous, stat, write: renewed, whole: true };
  }
  const write = addition(name, previous, block);
  return { name, file, previous, stat, write, whole: false };
}

function prepareConfiguration(root: string, settings: string, stack: string): PreparedChange {
  const { file, stat, previous } = checkDestination(root, 'temrax.config.json');
  if (previous !== undefined && lines(previous) !== lines(settings)) {
    const untouchedDefault =
      lines(previous) === lines(nodeDefaultSettings) ||
      lines(previous) === lines(pythonDefaultSettings);
    if (stack === COMMAND_STACK && untouchedDefault) {
      const write = previous.includes('\r\n') ? settings.replaceAll('\n', '\r\n') : settings;
      return { name: 'temrax.config.json', file, previous, stat, write, whole: true };
    }
    conflict('temrax.config.json');
  }
  const write = previous === undefined ? settings : '';
  return { name: 'temrax.config.json', file, previous, stat, write, whole: false };
}

const CLAUDE_SETTINGS = '.claude/settings.json';
const CLAUDE_SKILLS = '.claude/skills';
const AGENTS_SKILLS = '.agents/skills';
const MAXIMUM_REFUSALS = 3;
const MAXIMUM_COMMANDS = 32;

type SkillsLinkResolution =
  | { readonly kind: 'default' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'follow'; readonly folder: string }
  | { readonly kind: 'skip'; readonly reason: string };

function isTrackedSymlink(host: Host, root: string, path: string): boolean {
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return false;
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    const output = execFileSync(git, ['ls-tree', 'HEAD', '--', path], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return output.startsWith('120000 ');
  } catch {
    return false;
  }
}

function readLinkTarget(host: Host, root: string, name: string, stat: Stats): string | null {
  const full = join(root, name);
  if (stat.isSymbolicLink()) return readlinkSync(full);
  if (host.platform === 'win32' && stat.isFile() && isTrackedSymlink(host, root, name)) {
    const text = readFileSync(full, 'utf8');
    if (text.length > 0 && !/[\r\n\0]/u.test(text)) return text;
  }
  return null;
}

/**
 * `.claude/skills` may be a tracked symlink in repositories that share skills across clients.
 * Follow it only when it resolves to an existing directory strictly inside the repository that
 * does not collide with `.agents/skills`; otherwise skip Claude skill installation and report it.
 */
function resolveClaudeSkillsFolder(host: Host, root: string): SkillsLinkResolution {
  if (!lstatSync(join(root, '.claude'), { throwIfNoEntry: false })?.isDirectory())
    return { kind: 'default' };
  const full = join(root, CLAUDE_SKILLS);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return { kind: 'default' };
  const target = readLinkTarget(host, root, CLAUDE_SKILLS, stat);
  if (target === null) return { kind: 'conflict' };
  const realRoot = realpathSync.native(root);
  const candidate = resolve(dirname(full), target);
  let realTarget: string;
  try {
    realTarget = realpathSync.native(candidate);
  } catch {
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link whose target "${target}" does not exist`,
    };
  }
  if (!realTarget.startsWith(realRoot + sep))
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that points outside the repository`,
    };
  if (!statSync(realTarget).isDirectory())
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that does not point to a folder`,
    };
  const folder = relative(realRoot, realTarget).split(sep).join('/');
  const lowered = folder.toLowerCase();
  if (lowered === '.git' || lowered.startsWith('.git/'))
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} is a link that points into .git`,
    };
  if (host.platform === 'win32' ? lowered === AGENTS_SKILLS : folder === AGENTS_SKILLS)
    return {
      kind: 'skip',
      reason: `${CLAUDE_SKILLS} links directly to ${AGENTS_SKILLS}, which already receives the shared skill files`,
    };
  return { kind: 'follow', folder };
}

/** The settings with our restrictions, or `null` when somebody has to add them by hand. */
function prepareSettings(root: string) {
  const stat = lstatSync(join(root, CLAUDE_SETTINGS), { throwIfNoEntry: false });
  if (!stat) return prepare(root, CLAUDE_SETTINGS, json({ permissions: { deny } }));
  if (!stat.isFile() || stat.nlink !== 1) return null;
  const file = join(root, CLAUDE_SETTINGS);
  const bytes = readFileSync(file);
  const previous = bytes.toString('utf8');
  const text = Buffer.from(previous).equals(bytes) ? withDenied(previous, deny) : null;
  if (text === null) return null;
  const write = text === previous ? '' : text;
  return { name: CLAUDE_SETTINGS, file, previous, stat, write, whole: true };
}

/**
 * The file behind `AGENTS.md` or `CLAUDE.md`. Many projects keep one text for all clients and make
 * the other name a link to it. Git writes such a link as a file with the target's name on Windows.
 */
export function instructionFile(
  platform: NodeJS.Platform,
  root: string,
  name: 'AGENTS.md' | 'CLAUDE.md',
) {
  const other = name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
  const stat = lstatSync(join(root, name), { throwIfNoEntry: false });
  const target = stat?.isSymbolicLink()
    ? readlinkSync(join(root, name))
    : stat?.isFile() && stat.size < 20 && platform === 'win32'
      ? readFileSync(join(root, name), 'utf8')
      : null;
  const linked = target?.replace(/^\.[\\/]/u, '') === other;
  return linked && lstatSync(join(root, other), { throwIfNoEntry: false })?.isFile() ? other : name;
}

function onPath(host: Host, name: string) {
  const dirs = (host.environment.PATH ?? '')
    .split(delimiter)
    .filter((p) => isAbsolute(p) && !/(?:^|[\\/])node_modules(?:[\\/]|$)/iu.test(p));
  const names = host.platform === 'win32' ? [name + '.exe', name + '.cmd'] : [name];
  return Boolean(installedProgram(dirs.flatMap((dir) => names.map((file) => join(dir, file)))));
}

function stackOf(root: string) {
  const has = (file: string) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile();
  const node = has('package.json');
  const python = has('pyproject.toml') || has('pytest.ini') || has('requirements.txt');
  return node && python ? 'mixed' : python ? 'python' : node ? 'node' : 'unknown';
}

const notRunText = ({ technology, folder, file, reason }: TestsNotRun) =>
  `${technology} tests in "${folder}" do not run: "${file}" ${reason}.`;

const placeOf = ({ preset, folder }: FoundProject) =>
  `${preset.title} in ${folder === '.' ? 'the repository root' : `"${folder}"`}`;

const TECHNOLOGY_HINTS: Readonly<Record<string, string>> = {
  Go: 'Name the test command, for example: temrax init --test-command "go test -json -count=1 ./..." --test-format go-json --test-reports stdout.',
  '.NET':
    'Name the test command, for example: temrax init --test-command "dotnet test --no-restore --results-directory {reports} --logger trx" --test-format trx --test-reports "{reports}/**/*.trx".',
  'Java or Kotlin':
    'Name the test command, for example: temrax init --test-command "mvn --batch-mode verify" --test-reports "**/target/surefire-reports/TEST-*.xml".',
  Rust: 'Name the test command, for example: temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail" --test-reports "target/nextest/ci/junit.xml".',
  JavaScript:
    'Name the test command, for example: temrax init --test-command "npx --no-install jest --ci --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  Python:
    'Name the test command, for example: temrax init --test-command "pytest -p no:cacheprovider --junitxml={reports}/pytest.xml" --test-reports "{reports}/pytest.xml".',
  PHP: 'Name the test command, for example: temrax init --test-command "php vendor/bin/phpunit --do-not-cache-result --log-junit {reports}/phpunit.xml" --test-reports "{reports}/phpunit.xml".',
  Ruby: 'Name the test command, for example: temrax init --test-command "bundle exec rspec --format json --out {reports}/rspec.json" --test-format rspec-json --test-reports "{reports}/rspec.json".',
  'C or C++':
    'Name the test command, for example: temrax init --test-command "ctest --output-junit {reports}/ctest.xml" --test-reports "{reports}/ctest.xml".',
  Scala:
    'Name the test command, for example: temrax init --test-command "sbt test" --test-reports "**/target/test-reports/TEST-*.xml".',
  Swift:
    'Name the test command, for example: temrax init --test-command "swift test --parallel --xunit-output {reports}/swift.xml" --test-reports "{reports}/swift*.xml".',
  Elixir:
    'Name the test command, for example: temrax init --test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME.',
  'Dart or Flutter':
    'Name the test command, for example: temrax init --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml" --test-environment PUB_CACHE --test-environment DART_SDK.',
};

const GENERAL_COMMAND_HINT =
  'Name the test command with --test-command and --test-reports, for example: temrax init --test-command "<command>" --test-reports "<path/to/junit.xml>".';

const unknownProject = () =>
  new CliRefusal('stack_unknown', `Temrax recognizes no project here. ${GENERAL_COMMAND_HINT}`);

const lowercaseFirst = (text: string) =>
  text.length > 0 ? text[0]!.toLowerCase() + text.slice(1) : text;

function hintForTechnology(title: string, sample?: PresetCommand): string {
  const knownHint = TECHNOLOGY_HINTS[title];
  if (knownHint) return knownHint;
  if (sample) {
    const line = [sample.tool, ...(sample.args ?? [])].join(' ');
    const reports =
      sample.reports === 'stdout' ? 'stdout' : (sample.reports[0]?.files ?? '{reports}/tests.xml');
    const format = sample.format === 'junit-xml' ? '' : ` --test-format ${sample.format}`;
    return `Name the test command, for example: temrax init --test-command ${JSON.stringify(line)}${format} --test-reports ${JSON.stringify(reports)}.`;
  }
  return GENERAL_COMMAND_HINT;
}

function runGit(host: Host, root: string, args: readonly string[]): string | null {
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    return execFileSync(git, ['-C', root, ...args], {
      env: { ...host.environment, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

function diagnoseCheckoutRefusal(host: Host, root: string, fallback: string): string {
  const top = runGit(host, root, ['rev-parse', '--show-toplevel']);
  if (top === null)
    return 'This folder is not a Git repository. Clone your GitHub repository first (or run "git init" and add a GitHub "origin" remote), then run "temrax init" in its root folder.';
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(root))
      return 'Run "temrax init" from the root folder of your Git repository, not a subfolder.';
  } catch {
    /* Fall through to remote check. */
  }
  const remote = runGit(host, root, ['remote', 'get-url', 'origin']);
  if (remote === null || remote.trim() === '')
    return 'This repository has no "origin" remote. Connect it to GitHub with "git remote add origin https://github.com/<owner>/<repo>.git" and push "main", then run "temrax init".';
  // Never echo the remote URL itself in case it contains credentials.
  if (
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/iu.test(remote.trim())
  )
    return 'The "origin" remote is not a GitHub repository. Temrax works with GitHub repositories on github.com.';
  if (runGit(host, root, ['symbolic-ref', '--short', 'HEAD']) === null)
    return 'This checkout is on a detached HEAD, not a branch. Run "git switch main" and "git pull --ff-only", then run "temrax init" again.';
  return fallback;
}

interface UncommittedState {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
}

function uncommittedPaths(host: Host, root: string): UncommittedState | null {
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return null;
  const output = runGit(host, root, ['status', '--porcelain=v1', '-z']);
  if (output === null) return null;
  const norm = (path: string) => (host.platform === 'win32' ? path.toLowerCase() : path);
  const files = new Set<string>();
  const dirs = new Set<string>();
  const parts = output.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path.endsWith('/')) dirs.add(norm(path));
    else files.add(norm(path));
    if (status.includes('R') || status.includes('C')) {
      const origin = parts[index + 1];
      if (origin) files.add(norm(origin));
      index += 1;
    }
  }
  return { files, dirs };
}

/** The commands of the presets, and the tests they see but do not start. */
function recognized(root: string, paths: readonly string[], adapter: 'node' | 'python' | null) {
  const notRun: TestsNotRun[] = [];
  const observed: { readonly project: FoundProject; readonly answer: PresetAnswer }[] = [];
  const tracked = notingNotRun(findProjects(paths), notRun).map((entry): FoundProject => ({
    folder: entry.folder,
    preset: {
      ...entry.preset,
      commands: (project) => {
        const answer = entry.preset.commands(project);
        observed.push({ project: entry, answer });
        return answer;
      },
    },
  }));
  try {
    return { ...recognizedCommands(root, paths, adapter, tracked), notRun };
  } catch (error) {
    if (error instanceof CliRefusal && error.code === 'stack_unsupported') {
      const refused = observed.filter(
        (item): item is { readonly project: FoundProject; readonly answer: string } =>
          typeof item.answer === 'string',
      );
      if (refused.length > MAXIMUM_REFUSALS) {
        const shown = refused
          .slice(0, MAXIMUM_REFUSALS)
          .map(({ project, answer }) => `Found ${placeOf(project)}. ${answer}`)
          .join(' ');
        const rest = refused.length - MAXIMUM_REFUSALS;
        throw new CliRefusal(
          'stack_unsupported',
          `${shown} And ${rest} more ${rest === 1 ? 'project' : 'projects'} could not be configured automatically.`,
        );
      }
      if (refused.length === 0) {
        const covered = observed.filter(
          (
            item,
          ): item is {
            readonly project: FoundProject;
            readonly answer: Exclude<PresetAnswer, string>;
          } => typeof item.answer !== 'string' && item.answer.commands.length > 0,
        );
        const total = covered.reduce((sum, item) => sum + item.answer.commands.length, 0);
        if (total > MAXIMUM_COMMANDS) {
          const titles = [...new Set(covered.map(({ project }) => project.preset.title))];
          const primary = titles[0]!;
          const sample = covered[0]?.answer.commands[0];
          const label = titles.length === 1 ? `${primary} ` : '';
          throw new CliRefusal(
            'stack_unsupported',
            `Found ${total} ${label}test commands, and Temrax runs at most ${MAXIMUM_COMMANDS} test commands. ${hintForTechnology(primary, sample)}`,
          );
        }
      }
    }
    // Without any other test, tailor the guidance to the recognized technology rather than another language.
    if (!(error instanceof CliRefusal) || error.code !== 'stack_unknown') throw error;
    if (observed.length > 0) {
      const places = observed.map(({ project }) => placeOf(project)).join(', ');
      const withoutTests = observed.flatMap(({ project, answer }) =>
        typeof answer === 'string'
          ? []
          : (answer.withoutTests ?? []).map((folder) => posix.join(project.folder, folder)),
      );
      const folders = withoutTests.map((folder) => `"${folder}"`).join(', ');
      const titles = [...new Set(observed.map(({ project }) => project.preset.title))];
      const commandHint =
        titles.length === 1 ? hintForTechnology(titles[0]!) : GENERAL_COMMAND_HINT;
      const base = `Found ${places}, but no test${folders ? ' in ' + folders : ''}. Add a test and run "temrax init" again, or ${lowercaseFirst(commandHint)}`;
      const parts = notRun.length > 0 ? [base, ...notRun.map(notRunText)] : [base];
      throw new CliRefusal(error.code, parts.join(' '));
    }
    if (notRun.length === 0) throw error;
    throw new CliRefusal(error.code, [error.message, ...notRun.map(notRunText)].join(' '));
  }
}

/**
 * What setup writes as the configuration. A project with only Node or only Python keeps its own
 * adapter. Every other project gets test commands: the ones it already has, the ones the caller
 * names or the ones of the presets.
 */
async function stackSettings(host: Host, root: string, options: ParsedOptions) {
  const own = stackOf(root);
  const adapter = own === 'node' || own === 'python' ? own : null;
  const withStack = (stack: object) => ({
    ...configuration,
    evidence: { ...configuration.evidence, stack },
  });
  const standard = {
    stack: own,
    settings: json(own === 'python' ? withStack({ adapter: 'python' }) : configuration),
    commands: [],
    notCovered: [],
  };
  const files = await projectFiles(host, root);
  const { committed, paths } = files;
  const withCommands = ({ commands, environment, withoutTests = [] }: CommandSetup) => {
    checkCommitted(commands, committed);
    const stack = {
      adapter: COMMAND_STACK,
      commands,
      ...(environment.length > 0 ? { environment } : {}),
    };
    const settings = json({ ...withStack(stack), schemaVersion: 10 });
    checkCommands(settings);
    return { stack: COMMAND_STACK, settings, commands, notCovered: withoutTests };
  };

  const named = namedCommands(options, files);
  if (named) return withCommands(named);
  const kept = ownCommands(root);
  if (kept) return { ...standard, stack: COMMAND_STACK, settings: kept };
  const { setup, notCovered, notRun } = recognized(root, paths, adapter);
  const file = join(root, 'temrax.config.json');
  const isSetUp =
    adapter !== null &&
    lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
    lines(readFileSync(file, 'utf8')) === lines(standard.settings);
  if (setup && !isSetUp) {
    const readFile = (relative: string) => {
      const full = join(root, relative);
      return lstatSync(full, { throwIfNoEntry: false })?.isFile()
        ? readFileSync(full, 'utf8')
        : null;
    };
    return {
      ...withCommands(setup),
      profiles: nextestProfiles(setup.commands, paths),
      externalNote: javascriptExternalNote(setup.commands, paths, readFile),
      notRun,
    };
  }
  if (committed && own === 'unknown') throw unknownProject();
  return { ...standard, notCovered, notRun };
}

export async function init(argv: readonly string[], host: Host) {
  const options = parseOptions(argv, { '--repository': 'value', ...COMMAND_OPTIONS });
  const arg = options.value('--repository');
  const root = arg === undefined ? process.cwd() : hostPath(host, arg, '--repository');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) conflict('repository');
  const selected = await stackSettings(host, root, options);
  const { stack, settings, commands, notCovered } = selected;
  const profiles = 'profiles' in selected ? selected.profiles : [];
  const externalNote = 'externalNote' in selected ? selected.externalNote : null;
  const notRun = 'notRun' in selected ? selected.notRun : [];
  const clients = ['claude', 'codex', 'agy'].filter((name) => onPath(host, name));
  if (arg === undefined) {
    if (stack === 'unknown') throw unknownProject();
    let checkout;
    try {
      checkout = await project(host, root);
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'checkout_refused')
        throw new CliRefusal(
          'checkout_refused',
          diagnoseCheckoutRefusal(host, root, error.message),
        );
      throw error;
    }
    try {
      await checkDefaultBranch(host, checkout);
    } catch (error) {
      if (error instanceof CliRefusal && error.code === 'base_changed')
        throw new CliRefusal(
          'base_changed',
          checkout.branch !== 'main'
            ? `You are on branch "${checkout.branch}", not the default branch "main". Run "git switch main" and "git pull --ff-only", then run "temrax init" again.`
            : 'Branch "main" does not match the current main branch on GitHub. Run "git fetch origin" and "git pull --ff-only", then run "temrax init" again.',
        );
      throw error;
    }
    if (!(await checkLauncher(host)))
      throw new CliRefusal('launcher_failed', 'Run temrax doctor to diagnose host supervision.');
  }

  // Check all destinations before the first write. No existing file is ever truncated.
  const agents = prepareProcedure(root, instructionFile(host.platform, root, 'AGENTS.md'));
  const claude = instructionFile(host.platform, root, 'CLAUDE.md');
  const restrictions = prepareSettings(root);
  const claudeSkills = resolveClaudeSkillsFolder(host, root);
  if (claudeSkills.kind === 'conflict') conflict(CLAUDE_SKILLS);
  const notInstalled: string[] = [];
  const preparedSkills: PreparedChange[] = [];
  for (const { name, text } of skillFiles) {
    if (name.startsWith(`${CLAUDE_SKILLS}/`)) {
      if (claudeSkills.kind === 'skip') {
        notInstalled.push(name);
        continue;
      }
      if (claudeSkills.kind === 'follow') {
        const targetName = posix.join(claudeSkills.folder, name.slice(CLAUDE_SKILLS.length + 1));
        preparedSkills.push(prepare(root, targetName, text));
        continue;
      }
    }
    preparedSkills.push(prepare(root, name, text));
  }
  const planned = [
    prepareConfiguration(root, settings, stack),
    agents,
    // One text for all clients needs no import.
    ...(claude === agents.name ? [] : [prepare(root, claude, '@AGENTS.md', true)]),
    ...(restrictions ? [restrictions] : []),
    ...preparedSkills,
    ...profiles.map(({ name, text }) => prepare(root, name, text)),
  ].filter((change) => change.write);
  const norm = (path: string) => (host.platform === 'win32' ? path.toLowerCase() : path);
  const seen = new Set<string>();
  const changes: PreparedChange[] = [];
  for (const change of planned) {
    const key = norm(change.name);
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push(change);
  }

  const dirty = uncommittedPaths(host, root);
  if (dirty !== null && changes.length > 0) {
    const dirtyTargets = changes
      .filter(({ name, previous }) => {
        const key = norm(name);
        if (dirty.files.has(key)) return true;
        if (previous !== undefined) {
          for (const dir of dirty.dirs) if (key.startsWith(dir)) return true;
        }
        return false;
      })
      .map((change) => change.name);
    if (dirtyTargets.length > 0)
      throw new CliRefusal(
        'init_conflict',
        `Uncommitted changes exist in ${dirtyTargets.join(', ')}. Commit or revert them before running temrax init.`,
      );
  }
  const hasOtherUncommitted =
    dirty !== null && changes.length > 0 && (dirty.files.size > 0 || dirty.dirs.size > 0);

  for (const { file, name, write, previous, stat, whole } of changes) {
    if (previous === undefined) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, write, { flag: 'wx' });
      continue;
    }
    if (whole) {
      const draft = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(draft, write, { flag: 'wx', mode: stat!.mode & 0o777 });
        const current = lstatSync(file);
        if (current.ino !== stat!.ino || readFileSync(file, 'utf8') !== previous) conflict(name);
        renameSync(draft, file);
      } finally {
        rmSync(draft, { force: true });
      }
      continue;
    }
    const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (
        !stat ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino ||
        current.nlink !== 1 ||
        readFileSync(fd, 'utf8') !== previous
      )
        conflict(name);
      writeFileSync(fd, write);
    } finally {
      closeSync(fd);
    }
  }
  const changed = changes.map((c) => c.name);
  const extended = changes.filter(({ previous }) => previous !== undefined).map((c) => c.name);
  const scripts = lonelyScripts(commands);
  const otherChangesNote = hasOtherUncommitted
    ? `Other uncommitted changes are in this folder; commit only these setup files: ${changed.join(', ')}.`
    : null;
  host.write(
    JSON.stringify({
      command: 'init',
      exit: EXIT.passed,
      stack,
      ...(commands.length > 0 ? { commands } : {}),
      ...(notCovered.length > 0 ? { notCovered } : {}),
      ...(notRun.length > 0 ? { notRun } : {}),
      ...(scripts.length > 0 ? { scriptOnly: scripts } : {}),
      clients,
      hostChecked: arg === undefined,
      changed,
      ...(changes.length === 0 ? { message: 'Already set up.' } : {}),
      ...(extended.length > 0 ? { extended } : {}),
      ...(notInstalled.length > 0 ? { notInstalled } : {}),
      ...(restrictions ? {} : { addByHand: { file: CLAUDE_SETTINGS, permissions: { deny } } }),
      ...(otherChangesNote ? { note: otherChangesNote } : {}),
    }),
  );
  // Keep stdout as a single JSON result, including when piped to another tool.
  const reports = reportsInCheckout(commands);
  const notes = [
    ...(stack === COMMAND_STACK
      ? notCovered.map(({ technology, folder }) => `${technology} in "${folder}" has no tests.`)
      : notCovered.length > 0
        ? [
            `Temrax does not test ${notCovered.map((other) => `${other.technology} in "${other.folder}"`).join(', ')}. To cover all, name every test command with --test-command and --test-reports.`,
          ]
        : []),
    ...notRun.map(notRunText),
    ...(notInstalled.length > 0 && claudeSkills.kind === 'skip'
      ? [`Temrax did not install ${notInstalled.join(', ')}: ${claudeSkills.reason}.`]
      : []),
    ...(externalNote ? [externalNote] : []),
    ...(scripts.length > 0
      ? [
          `Only a change to ${scripts.join(', ')} itself needs its own pull request. If the script loads further files, add them under "wrapper" in temrax.config.json.`,
        ]
      : []),
    ...(changes.length > 0 && reports.length > 0
      ? [`Git has to ignore the test reports: ${reports.join(', ')}.`]
      : []),
    ...(extended.length > 0
      ? [`Temrax added its part to ${extended.join(', ')}. Everything else in there stays.`]
      : []),
    ...(restrictions
      ? []
      : [
          `Temrax left ${CLAUDE_SETTINGS} as it is, because it cannot read a list in permissions.deny there. Add these entries to that list: ${deny.map((entry) => JSON.stringify(entry)).join(', ')}.`,
        ]),
    ...(otherChangesNote ? [otherChangesNote] : []),
    changes.length
      ? 'Next, review the setup files with your client before committing them.'
      : 'Already set up. Next, open the project in your client and ask it to deliver a change.',
  ];
  host.terminal?.()?.show(notes.join('\n'));
  return EXIT.passed;
}
