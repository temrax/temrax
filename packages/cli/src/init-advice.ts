import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { temraxCommand, temraxInvocation } from './cli-name.ts';
import { commandWords } from './commands/command-line.ts';
import { checkSubmodules, parseGithubOrigin } from '@temrax/verify';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import type { TestsNotRun } from './presets/index.ts';
import type { PresetCommand } from './presets/types.ts';
import { wholeSuiteAdvice } from './presets/whole-suite.ts';
import { gitExecutable } from './settings.ts';
import { shellWord } from './shell-word.ts';

export const PYTHON_PROJECT_FILES = 'pyproject.toml, pytest.ini, requirements.txt, or setup.py';
export const PYTHON_TEST_COMMAND =
  'python -B -m pytest -p no:cacheprovider --junitxml={reports}/pytest.xml';
export const PYTHON_CACHE_TEST_COMMAND =
  'python -B -m pytest -o cache_dir={reports}/pytest-cache --junitxml={reports}/pytest.xml';

export const TECHNOLOGY_HINTS: Readonly<Record<string, string>> = {
  Go: 'Name the test command, for example: temrax init --test-command "go test -json -count=1 ./..." --test-format go-json --test-reports stdout.',
  '.NET':
    'If "dotnet test" discovers your tests and supports the TRX logger, run temrax init --test-command "dotnet test --no-restore --disable-build-servers --results-directory {reports} --logger trx" --test-format trx --test-reports "{reports}/**/*.trx". For a standalone test program, configure it to write JUnit XML and pair its command with that report path instead.',
  'Java or Kotlin':
    'If the build skips tests, enable them in Maven or Gradle and run "temrax init" again. For a custom test task, pass it with --test-command and give its JUnit XML files with --test-reports, for example: temrax init --test-command "mvn --batch-mode --no-transfer-progress -DskipTests=false test" --test-reports "**/target/surefire-reports/TEST-*.xml" --test-environment JAVA_HOME --test-environment MAVEN_USER_HOME.',
  Rust: 'Name the test command, for example: temrax init --test-command "cargo nextest run --frozen --profile ci --no-tests fail" --test-reports "target/nextest/ci/junit.xml".',
  JavaScript:
    'Name the test command, for example: temrax init --test-command "npx --no-install jest --ci --json --outputFile={reports}/jest.json" --test-format jest-json --test-reports "{reports}/jest.json".',
  Python: `Name the test command, for example: temrax init --test-command "${PYTHON_TEST_COMMAND}" --test-reports "{reports}/pytest.xml".`,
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

export const GENERAL_COMMAND_HINT =
  'Check your CI settings for the test command (--test-command) and the JUnit XML file it writes (--test-reports). If you get only plain text, configure the runner to write JUnit XML with one result per test case. If "make test" writes results.xml, run temrax init --test-command "make test" --test-reports "results.xml".';

const PYTHON_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;
export const isPythonTest = (path: string) => PYTHON_TEST.test(path);

const SHELL_TEST = /(?:^|\/)(?:test(?:[-_.][^/]*)?|[^/]+[-_.]test|tests?\/run)\.sh$/u;

const withCli = (text: string) => text.replaceAll('temrax ', `${temraxInvocation()} `);

export const generalCommandHint = (): string => withCli(GENERAL_COMMAND_HINT);

export const notARepositoryAdvice = (): string =>
  `This folder is not a Git repository. Clone your repository first (or run "git init" and add an "origin" remote), then run "${temraxCommand('init')}" in its root folder.`;

export const subfolderAdvice = (): string =>
  `Run "${temraxCommand('init')}" from the root folder of your Git repository, not a subfolder.`;

/** A name alone cannot establish which program collects tests or produces reports. */
export function unknownProject(paths: readonly string[]): CliRefusal {
  const python = paths.find((path) => PYTHON_TEST.test(path));
  const shell = paths.find((path) => SHELL_TEST.test(path));
  let hint = generalCommandHint();
  if (python !== undefined) {
    hint = `${JSON.stringify(python)} matches a pytest file pattern. Temrax found no ${PYTHON_PROJECT_FILES}. For a custom runner, pass --test-command and --test-reports. Pytest can also run unittest.TestCase tests and write XML. If pytest collects your tests, ${lowercaseFirst(withCli(TECHNOLOGY_HINTS['Python']!))}`;
  } else if (shell !== undefined) {
    hint = `Check whether ${JSON.stringify(shell)} runs your tests and where it writes a report. ${generalCommandHint()}`;
  } else {
    hint += ` If there is no code yet, first commit the smallest project with one running test and run "${temraxCommand('init')}" again.`;
  }
  return new CliRefusal('stack_unknown', `Temrax recognizes no project here. ${hint}`);
}

const DOTFILE = /(?:^|\/)\.[^/.]+$/u;

// Any file that none of these names counts as code, so a project that Temrax does not know is still asked
// for its tests. Formats that can carry a program stay out, such as HTML, MDX and office files with macros.
const DOCUMENTS = [
  /(?:^|\/)(?:authors|changelog|codeowners|contributing|copying|licen[cs]e|notice|readme)$/iu,
  /\.(?:adoc|asciidoc|eml|markdown|md|rst|rtf|srt|vtt)$|(?<!(?:^|\/)cmakelists)\.txt$/iu,
  /\.(?:csv|docx?|mpp|numbers|od[gpst]|pages|pdf|pptx?|tsv|vsdx?|xlsx?)$/iu,
  /\.(?:avif|bmp|drawio|excalidraw|fig|gif|hei[cf]|ico|jpe?g|png|psd|sketch|svg|tiff?|webp)$/iu,
  /\.(?:m4a|mov|mp[34]|wav|webm)$/iu,
  // A leading dot makes no setting out of code: either nothing follows the name, or an ending for settings.
  DOTFILE,
  /(?:^\.[^/]+\/(?:.*\/)?|(?:^|\/)\.)[^/]+\.(?:ini|json[5c]?|properties|toml|ya?ml)$/iu,
];

/** Whether a file is by its name a text, an office file, a picture, a recording or a setting. */
export const isDocument = (path: string): boolean => DOCUMENTS.some((kind) => kind.test(path));

/** A script without an ending names its program in the first line. What cannot be read counts as one. */
function isScript(file: string): boolean {
  // Setup never opens a file that may hold secrets.
  if (/[\\/]\.env[^\\/]*$/iu.test(file)) return true;
  let fd: number | undefined;
  try {
    if (!lstatSync(file).isFile()) return true;
    fd = openSync(file, 'r');
    const start = Buffer.alloc(2);
    readSync(fd, start, 0, 2, 0);
    return start.toString('latin1') === '#!';
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether a repository holds no code yet, only texts such as its requirements. Uncommitted files count. */
export function holdsOnlyDocuments(host: Host, root: string): boolean {
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return false;
  const args = ['ls-files', '--cached', '--others', '--exclude-standard', '-z'];
  const paths = runGit(host, root, args)?.split('\0');
  const isText = (path: string) =>
    isDocument(path) && !(DOTFILE.test(path) && isScript(join(root, path)));
  return paths?.every((path) => path === '' || isText(path)) ?? false;
}

/** What comes next without any code: planning now, and a first test before the first delivery. */
export const planningAdvice = (isNew: boolean, init: string): string =>
  `${
    isNew
      ? 'Temrax found no code here yet, so it set up planning only. Commit these files to the default branch, then'
      : 'Temrax still finds no code here. Planning is set up:'
  } use temrax-spec to turn the requirements into a plan. Temrax delivers nothing before a test runs here, so keep the plan's pull request open. Once the user has chosen the technology, commit the smallest project with one running test to the default branch and run "${init}" again. Then deliver the plan first.`;

export const lowercaseFirst = (text: string) =>
  text.length > 0 ? text[0]!.toLowerCase() + text.slice(1) : text;

const DOTNET_PROJECT = /\.(?:cs|fs|vb)proj$/iu;

/** The .NET projects that hold tests, by their own name or by the name of a file that is theirs. */
function dotnetTestProjects(paths: readonly string[]): number {
  const projects = paths.filter((path) => DOTNET_PROJECT.test(path));
  const owners = new Set(
    projects.filter((path) => /(?:tests?|specs?)\.\w+$/iu.test(posix.basename(path))),
  );
  for (const path of paths) {
    if (!/(?:tests?|specs?)\.(?:cs|fs|vb)$/iu.test(path)) continue;
    const owner = projects
      .filter((project) => path.startsWith(`${posix.dirname(project)}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (owner !== undefined) owners.add(owner);
  }
  return owners.size;
}

/** Returns a Microsoft.Testing.Platform TRX hint when `global.json` selects MTP, else `null`. */
export function dotnetMtpHint(
  root: string,
  folder: string,
  paths: readonly string[],
  notRun: readonly TestsNotRun[],
): string | null {
  const candidates = folder === '.' ? ['global.json'] : [`${folder}/global.json`, 'global.json'];
  let isMtp = false;
  for (const rel of candidates) {
    if (!paths.includes(rel)) continue;
    try {
      const full = join(root, ...rel.split('/'));
      const stats = lstatSync(full);
      if (!stats.isFile() || stats.size > 1024 * 1024) continue;
      const parsed = JSON.parse(readFileSync(full, 'utf8').replace(/^\uFEFF/u, '')) as unknown;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        'test' in parsed &&
        parsed.test !== null &&
        typeof parsed.test === 'object' &&
        !Array.isArray(parsed.test) &&
        (parsed.test as { readonly runner?: unknown }).runner === 'Microsoft.Testing.Platform'
      ) {
        isMtp = true;
        break;
      }
    } catch {
      /* ignore unreadable or non-JSON global.json */
    }
  }
  if (!isMtp) return null;
  const projectFile = (() => {
    const dotnetFile = notRun.find(({ technology }) => technology === '.NET')?.file;
    if (dotnetFile) {
      let dir = posix.dirname(dotnetFile);
      while (dir !== '' && dir !== '.') {
        const hit = paths.find((path) => posix.dirname(path) === dir && DOTNET_PROJECT.test(path));
        if (hit) return hit;
        const parent = posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return null;
  })();
  const relativeProject =
    projectFile === null
      ? null
      : folder === '.'
        ? projectFile
        : projectFile.startsWith(`${folder}/`)
          ? projectFile.slice(folder.length + 1)
          : null;
  const projectWords = (() => {
    if (
      relativeProject === null ||
      /[\u0000-\u001f\u007f"'$`\\!%\u201c\u201d\u201e\u2018\u2019]/u.test(relativeProject)
    )
      return null;
    const target = `./${relativeProject}`;
    const token = /\s/u.test(target) ? `'${target}'` : target;
    const expected = [
      'dotnet',
      'test',
      '--project',
      target,
      '--no-restore',
      '-p:UseSharedCompilation=false',
      '--results-directory',
      '{reports}',
      '--report-trx',
      '--report-trx-filename',
      'dotnet.trx',
    ];
    const cmd = `dotnet test --project ${token} --no-restore -p:UseSharedCompilation=false --results-directory {reports} --report-trx --report-trx-filename dotnet.trx`;
    return isDeepStrictEqual(commandWords(cmd), expected) ? cmd : null;
  })();
  const command =
    projectWords ??
    'dotnet test --no-restore -p:UseSharedCompilation=false --results-directory {reports} --report-trx --report-trx-filename dotnet.trx';
  return wholeSuiteAdvice(
    `Found .NET tests using Microsoft.Testing.Platform (from global.json), which automatic setup could not configure. Run ${temraxCommand('init')} --test-command "${command}" --test-format trx --test-reports "{reports}/dotnet.trx".`,
    { count: dotnetTestProjects(paths), isReplaceable: true, isSetUp: false },
  );
}

export function hintForTechnology(title: string, sample?: PresetCommand): string {
  if (sample && title === 'Java or Kotlin')
    return 'Name one command that runs them all with --test-command and its JUnit XML files with --test-reports.';
  const knownHint = TECHNOLOGY_HINTS[title];
  if (knownHint) return withCli(knownHint);
  if (sample) {
    const line = [sample.tool, ...(sample.args ?? [])].join(' ');
    const reports =
      sample.reports === 'stdout' ? 'stdout' : (sample.reports[0]?.files ?? '{reports}/tests.xml');
    const format = sample.format === 'junit-xml' ? '' : ` --test-format ${sample.format}`;
    return `Name the test command, for example: ${temraxCommand('init')} --test-command ${JSON.stringify(line)}${format} --test-reports ${JSON.stringify(reports)}.`;
  }
  return generalCommandHint();
}

/** Runs Git read-only with `core.fsmonitor=false` so repository hooks/monitors never run. */
export function runGit(
  host: Host,
  root: string,
  args: readonly string[],
  input?: string,
): string | null {
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    return execFileSync(git, ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
      env: { ...host.environment, GIT_TERMINAL_PROMPT: '0' },
      encoding: 'utf8',
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      input,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    // check-ignore exits with 1 when none of the paths matched.
    if (input !== undefined && error instanceof Error && 'status' in error && error.status === 1)
      return '';
    return null;
  }
}

export const NOT_A_REPOSITORY_ADVICE =
  'This folder is not a Git repository. Clone your repository first (or run "git init" and add an "origin" remote), then run "temrax init" in its root folder.';

export const SUBFOLDER_ADVICE =
  'Run "temrax init" from the root folder of your Git repository, not a subfolder.';

/** A nonempty prefix ends in a slash. The top itself can contain line breaks. */
export function checkRepositoryRoot(host: Host, root: string): string {
  const location = runGit(host, root, ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (location === null) throw new CliRefusal('checkout_refused', notARepositoryAdvice());
  if (/\/\r?\n$/u.test(location)) throw new CliRefusal('checkout_refused', subfolderAdvice());
  return location.trimEnd();
}

export function diagnoseCheckoutRefusal(
  host: Host,
  root: string,
  fallback: string,
  top = runGit(host, root, ['rev-parse', '--show-toplevel']),
): string {
  if (top === null) return notARepositoryAdvice();
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(root)) return subfolderAdvice();
  } catch {
    /* Fall through to remote check. */
  }
  const status = runGit(host, root, [
    '--no-optional-locks',
    'status',
    '--porcelain=v2',
    '--branch',
    '--untracked-files=no',
  ]);
  if (status?.startsWith('# branch.oid (initial)'))
    return `Make the first commit on "main" and publish that branch to GitHub through the "origin" remote before running "${temraxCommand('init')}".`;
  const remote = runGit(host, root, ['remote', 'get-url', 'origin']);
  if (remote === null || remote.trim() === '')
    return `This repository has no "origin" remote. Connect it with "git remote add origin <repository-url>" and push the default branch, then run "${temraxCommand('init')}".`;
  // Never echo a remote that may contain credentials.
  if (!parseGithubOrigin(remote.trim()))
    return `Check the address of the "origin" remote or run "${temraxCommand('init')} --repository <absolute-path>" for local setup.`;
  if (runGit(host, root, ['symbolic-ref', '--short', 'HEAD']) === null)
    return baseBranchMessage(null, 'main', { host, root });
  return fallback;
}

export function baseBranchMessage(
  branch: string | null,
  mainOrCheckout?: string | { readonly host: Host; readonly root: string },
  maybeCheckout?: { readonly host: Host; readonly root: string },
): string {
  const main = typeof mainOrCheckout === 'string' ? mainOrCheckout : 'main';
  const checkout = typeof mainOrCheckout === 'object' ? mainOrCheckout : maybeCheckout;
  if (branch === main)
    return `Branch "${main}" does not match the current ${main} branch on origin. Run "git fetch origin", then "git rev-list --left-right --count ${main}...origin/${main}" (ahead, behind). If only behind, run "git pull --ff-only origin ${main}". If only ahead, run "git push origin ${main}", then repeat the same "${temraxCommand('init')}" command. If both counts are positive, the branches have diverged. Reconcile them before retrying setup.`;
  if (checkout) {
    const list = runGit(checkout.host, checkout.root, ['worktree', 'list', '--porcelain', '-z']);
    if (!list?.startsWith('worktree ') || !list.endsWith('\0\0'))
      return `Temrax cannot locate "${main}", so check "git worktree list".`;
    if (list.split('\0').includes(`branch refs/heads/${main}`))
      return `Branch "${main}" is already checked out in another worktree. Run "${temraxCommand('init')}" in the folder marked [${main}] by "git worktree list".`;
  }
  const current =
    branch === null
      ? 'This checkout is on a detached HEAD, not a branch.'
      : `You are on branch "${branch}", not the default branch "${main}".`;
  return `${current} Run "git switch ${main}" and "git pull --ff-only", then run "${temraxCommand('init')}" again.`;
}

/** A clean status can hide files through personal rules that verification cannot rely on. */
export function personalIgnoreNote(host: Host, root: string): string | null {
  const others = runGit(host, root, [
    'ls-files',
    '--others',
    '--directory',
    '--no-empty-directory',
    '--exclude-per-directory=.gitignore',
    '-z',
  ]);
  if (!others) return null;
  return 'Git status looks clean, but verification sees extra files. After the setup commit, run "git ls-files --others --exclude-per-directory=.gitignore". Review the list. Commit shared files and add project rules for private or generated files to .gitignore.';
}

export interface UncommittedState {
  readonly files: ReadonlySet<string>;
  readonly dirs: ReadonlySet<string>;
}

export function uncommittedPaths(host: Host, root: string): UncommittedState | null {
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

export interface IgnoredFile {
  readonly name: string;
  /** The ignore file with the line that covers it. */
  readonly rule: string;
}

/** Those of the files that Git would leave out of a commit. It never ignores a file that it tracks. */
export function ignoredFiles(
  host: Host,
  root: string,
  names: readonly string[],
  tracked?: ReadonlySet<string>,
): readonly IgnoredFile[] {
  const args = ['-c', 'core.quotePath=false', 'check-ignore', '-v'];
  // Workspace entries used to be asked about separately. Keep the original answer for
  // quoted names and isolate a bad path (for example, one beyond a symlink) from its peers.
  let said: string | null;
  if (tracked && names.length > 1) {
    const quoted = names.some((name) => /["\\\x00-\x1f\x7f]/u.test(name));
    said = quoted ? null : runGit(host, root, [...args, '--stdin'], names.join('\n') + '\n');
    if (said === null) return names.flatMap((name) => ignoredFiles(host, root, [name], tracked));
  } else {
    said = runGit(host, root, [...args, '--', ...names]);
  }
  return (said ?? '').split('\n').flatMap((line) => {
    // The drive of a global ignore file on Windows has a colon, too.
    const match = /^(.+?):(\d+):(.*)\t(.+)$/u.exec(line);
    // A pattern with "!" takes a file back in.
    if (!match || match[3]!.startsWith('!')) return [];
    const [, source, at, pattern, name] = match as unknown as readonly string[];
    if (tracked && !tracked.has(source!)) return [];
    const path = tracked && names.length === 1 ? names[0]! : name!;
    return [{ name: path, rule: `"${pattern}" in ${source}, line ${at}` }];
  });
}

/**
 * What to do about them. Once a file is tracked, no ignore rule covers it any more, so one command settles it.
 * An exception in the ignore file would need three lines for a file in an ignored folder.
 */
export function ignoredNote(ignored: readonly IgnoredFile[], needed: readonly string[]): string {
  const vital = ignored.map(({ name }) => name).filter((name) => needed.includes(name));
  const missed =
    vital.length > 0
      ? `Without ${vital.join(' and ')} the tests cannot run in any other checkout.`
      : 'Nobody else would get what stands in there.';
  const words = ignored.map(({ name }) => shellWord(name));
  return words.includes(null)
    ? `${missed} Force Git to add only ${ignored.map(({ name }) => name).join(', ')} to the commit.`
    : `${missed} Add them with: git add --force ${words.join(' ')}`;
}

/** Keep personal ignore paths and raw patterns on the terminal. */
export function ignoredDetails(ignored: readonly IgnoredFile[]): readonly string[] {
  if (!ignored.length) return [];
  return [
    'Git ignores files of this setup and would leave them out of the commit:',
    ...ignored.map(({ name, rule }) => `  ${name} (${rule})`),
  ];
}

/** The submodules that the project has registered. Git holds each as an entry of its own mode. */
export function submodulesOf(host: Host, root: string): readonly string[] {
  return (runGit(host, root, ['ls-files', '--stage', '-z']) ?? '')
    .split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));
}

/** The exact submodule initialization command that verification names when a module is missing. */
export const SUBMODULE_INIT_COMMAND = 'git submodule update --init --recursive --checkout';

/** Advice shown when a registered submodule is not initialized so `verify run` would stop. */
export const submoduleNote = (submodules: readonly string[]): string =>
  `Git ${submodules.length === 1 ? 'submodule' : 'submodules'} ${submodules.join(', ')} ${submodules.length === 1 ? 'is' : 'are'} not initialized, so "${temraxCommand('verify run')}" will stop until ${submodules.length === 1 ? 'it is' : 'they are'} checked out. After checking the module sources, run "${SUBMODULE_INIT_COMMAND}" outside verification.`;

/**
 * Returns terminal advice only when verification would stop on a submodule; returns `null` when
 * there are no submodules or every registered submodule is initialized and clean.
 */
export async function submoduleAdvice(
  host: Host,
  root: string,
  submodules: readonly string[],
): Promise<string | null> {
  if (submodules.length === 0) return null;
  const uninitialized = submodules.filter((sub) => {
    try {
      lstatSync(join(root, ...sub.split('/'), '.git'));
      return false;
    } catch {
      return true;
    }
  });
  if (uninitialized.length > 0) return submoduleNote(uninitialized);
  const head = runGit(host, root, ['rev-parse', '--verify', 'HEAD^{commit}'])?.trim() ?? null;
  if (!head) return null;
  try {
    const git = gitExecutable(host, parseOptions([], {}));
    const { issue } = await checkSubmodules({ repository: root, git }, head);
    if (!issue) return null;
    if (issue.hint.includes(SUBMODULE_INIT_COMMAND)) return submoduleNote(issue.submodules);
    return `"${temraxCommand('verify run')}" will stop: ${issue.hint}`;
  } catch {
    return `"${temraxCommand('verify run')}" will stop: Local submodule data could not be read. After checking the module sources, run "${SUBMODULE_INIT_COMMAND}" outside verification.`;
  }
}
