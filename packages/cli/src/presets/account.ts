// End-of-presets repository test account: after every technology preset runs, lists every
// remaining test-like suite or folder in the repository (by file name, folder, and minimal content
// checks for Playwright/k6/Robot) so nothing vanishes silently without a command, a `notRun` line,
// or a `withoutTests` entry. Keeps ordinary single-technology repositories quiet.
import { posix } from 'node:path';
import type { PresetCommand } from './types.ts';

export interface ObservedPreset {
  /** Project folder relative to repository root (`.` for root). */
  readonly folder: string;
  /** Preset display title, e.g. `Go`, `Java or Kotlin`, `JavaScript`. */
  readonly technology: string;
  /** Planned commands with `cwd` already normalized to repository-relative paths. */
  readonly commands: readonly PresetCommand[];
  /** Repository-relative folders reported under `withoutTests`. */
  readonly withoutTests: readonly string[];
}

export interface AccountNotRun {
  readonly technology: string;
  readonly folder: string;
  readonly file: string;
  readonly reason: string;
}

export interface RepositoryTestAccountInput {
  /** All tracked paths in the repository, sorted. */
  readonly paths: readonly string[];
  /** Safe reader rooted at the repository root. */
  readonly read: (path: string) => string | null;
  /** Every preset that ran before the account. */
  readonly observed: readonly ObservedPreset[];
  /** `notRun` entries already emitted by presets. */
  readonly notRun: readonly AccountNotRun[];
  /** When true, only Tier 1 named suites are accounted for (standalone repos with no supported preset). */
  readonly standaloneOnly?: boolean;
}

// Paths ignored when scanning for Tier 1 named external suites (preserves `.github/` for Bats/etc.).
const SUITE_IGNORED =
  /(?:^|\/)(?:\.git|node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs|__snapshots__|__fixtures__|__mocks__|bin|obj|target|build|dist|out)\//u;

// Paths ignored when scanning for Tier 2 generic `test/` and `tests/` folders.
const GENERIC_IGNORED =
  /(?:^|\/)(?:\.git|\.github|node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs|templates|__snapshots__|__fixtures__|__mocks__|bin|obj|target|build|dist|out|src\/main)\//iu;

const JS_EXT = /\.[cm]?[jt]sx?$/u;
const JS_SCRIPT_EXT = /\.[cm]?[jt]s$/u;
const JS_TEST_NAME = /\.(?:spec|test)\.[cm]?[jt]sx?$/u;
const PLAYWRIGHT_CONFIG = /(?:^|\/)playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;
const PLAYWRIGHT_FOLDER_SPEC = /(?:^|\/)playwright\/.*\.(?:spec|test)\.[cm]?[jt]sx?$/u;
const PLAYWRIGHT_IMPORT =
  /(?:from\s*|require\s*\(\s*)['"]@playwright\/(?:test|experimental-ct-[^'"]+)['"]/u;
const CYPRESS_CONFIG = /(?:^|\/)cypress\.config\.[cm]?[jt]s$/u;
const CYPRESS_FILE = /\.cy\.[cm]?[jt]sx?$/u;
const CYPRESS_FOLDER_FILE =
  /^(?:(.*)\/)?(cypress\/(?:e2e|integration|component|tests?|features))\/.*\.[cm]?[jt]sx?$/u;
const CYPRESS_ANY_FILE = /(?:^|\/)cypress\/.*\.[cm]?[jt]sx?$/u;
const CYPRESS_SUPPORT = /\/(?:support|fixtures|plugins|config)\//u;
const K6_FILE = /\.k6\.[cm]?[jt]s$/u;
const K6_FOLDER_FILE = /^(?:(.*)\/)?(k6)\/.*\.[cm]?[jt]s$/u;
const K6_CANDIDATE_FOLDER = /(?:^|\/)(?:tests?|perf|load|bench|benchmarks|stress|e2e|scripts)\//iu;
const K6_IMPORT =
  /(?:^|[\s;])(?:import\b[^;\n]*?\bfrom\s*|import\s*|require\s*\(\s*)['"]k6(?:\/[^'"]*)?['"]/mu;

function outermostTestFolder(path: string): string | null {
  const parts = path.split('/');
  // File must be inside the test folder, not named `test`/`tests` itself.
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!/^tests?$/iu.test(parts[i]!)) continue;
    // `src/test/` and `src/tests/` are standard test folders, whereas a namespace deeper inside
    // `src/<pkg>/Test/` (for example PHP `src/Monolog/Test/`) is library source code.
    const srcIndex = parts.lastIndexOf('src', i - 1);
    if (srcIndex >= 0 && srcIndex < i - 1) return null;
    return parts.slice(0, i + 1).join('/');
  }
  return null;
}

function goCommandDir(command: PresetCommand): string {
  const base = command.cwd ?? '.';
  const args = command.args ?? [];
  if (args[0] === '-C' && args[1]) return posix.join(base, args[1]);
  return base;
}

const HELPER_BASENAME =
  /^(?:conftest|__init__|test_helper|spec_helper|setup|teardown|helper|helpers|common|util|utils|bootstrap|mod|lib|types|constants|config|fixtures?|mocks?|fakes?|stubs?|data|index)\.[^/]+$/iu;

const NON_CODE_FILE = /\.(?:d\.[cm]?ts|h|hpp|hh|hxx)$/iu;

/** Maps lowercase file extension to technology name for Tier 2 `test/` / `tests/` folders. */
const EXTENSION_TECHNOLOGY: Readonly<Record<string, string>> = {
  '.py': 'Python',
  '.sh': 'Shell',
  '.bash': 'Shell',
  '.zsh': 'Shell',
  '.ksh': 'Shell',
  '.fish': 'Shell',
  '.ps1': 'PowerShell',
  '.rb': 'Ruby',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.ts': 'JavaScript',
  '.mts': 'JavaScript',
  '.cts': 'JavaScript',
  '.jsx': 'JavaScript',
  '.tsx': 'JavaScript',
  '.go': 'Go',
  '.rs': 'Rust',
  '.java': 'Java or Kotlin',
  '.kt': 'Java or Kotlin',
  '.kts': 'Java or Kotlin',
  '.groovy': 'Java or Kotlin',
  '.scala': 'Scala',
  '.cs': '.NET',
  '.fs': '.NET',
  '.vb': '.NET',
  '.php': 'PHP',
  '.c': 'C or C++',
  '.cc': 'C or C++',
  '.cpp': 'C or C++',
  '.cxx': 'C or C++',
  '.m': 'C or C++',
  '.mm': 'C or C++',
  '.swift': 'Swift',
  '.dart': 'Dart or Flutter',
  '.lua': 'Lua',
  '.pl': 'Perl',
  '.t': 'Perl',
  '.exs': 'Elixir',
  '.ex': 'Elixir',
};

/**
 * Filenames that unmistakably name a test file in their language (used to prioritize sample files
 * and to catch foreign-language test files placed inside an already-covered `test/` folder).
 */
function explicitTestTechnology(path: string): string | null {
  const base = posix.basename(path);
  if (/^(?:test_.*|.*_test)\.py$/u.test(base)) return 'Python';
  if (/_test\.go$/u.test(base)) return 'Go';
  if (JS_TEST_NAME.test(base)) return 'JavaScript';
  if (
    /(?:(?:Test|Tests|IT)\.(?:java|kt|kts|groovy)|Spec\.(?:kt|groovy)|^Test.*\.java)$/u.test(base)
  )
    return 'Java or Kotlin';
  if (/(?:Test|Tests|Spec|Suite)\.scala$/u.test(base)) return 'Scala';
  if (/(?:Test|Tests|Spec)\.(?:cs|fs|vb)$/u.test(base)) return '.NET';
  if (/(?:Test|Tests)\.php$/u.test(base)) return 'PHP';
  if (/(?:_test|_spec)\.rb$/u.test(base)) return 'Ruby';
  if (/_test\.rs$/u.test(base)) return 'Rust';
  if (/_test\.dart$/u.test(base)) return 'Dart or Flutter';
  if (/(?:Test|Tests)\.swift$/u.test(base)) return 'Swift';
  if (/^(?:test_.*|.*_test)\.(?:sh|bash)$/u.test(base)) return 'Shell';
  if (/\.t$/u.test(base)) return 'Perl';
  if (/(?:_test\.(?:zig|nim|jl|r|erl|clj|hs|ml)|^test_.*\.R$|_SUITE\.erl)$/u.test(base))
    return 'Other';
  return null;
}

const isWithin = (folder: string, parent: string) =>
  parent === '.' || folder === parent || folder.startsWith(`${parent}/`);

function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

function hasLuaProject(paths: readonly string[]): boolean {
  return paths.some(
    (path) =>
      !SUITE_IGNORED.test(path) &&
      (/\.lua$/u.test(path) || /(?:^|\/)\.(?:busted|specl)$/u.test(path)),
  );
}

function isRobotTestSuite(path: string, read: (path: string) => string | null): boolean {
  const text = read(path);
  if (text === null || text.trim().length === 0) return true;
  if (!/^\*{3}\s+/mu.test(text)) return true;
  return /^\*{3}\s+(?:Test\s+Cases|Tasks)\s*\*{3}/imu.test(text);
}

function commandCoversTool(
  observed: readonly ObservedPreset[],
  folder: string,
  matches: (command: PresetCommand, technology: string) => boolean,
): boolean {
  for (const obs of observed) {
    for (const command of obs.commands) {
      const cwd = command.cwd ?? '.';
      if (isWithin(folder, cwd) && matches(command, obs.technology)) return true;
    }
  }
  return false;
}

function notRunMentions(
  notRun: readonly AccountNotRun[],
  folder: string,
  technology: string,
  keyword?: RegExp,
): boolean {
  return notRun.some(
    (entry) =>
      isWithin(folder, entry.folder) &&
      (entry.technology === technology ||
        (keyword !== undefined && (keyword.test(entry.reason) || keyword.test(entry.file)))),
  );
}

function isPlaywrightCommand(command: PresetCommand, technology: string): boolean {
  if (command.tool === 'playwright' || command.name.includes('playwright')) return true;
  if (command.args?.some((arg) => /(?:^|\/)playwright$/u.test(arg))) return true;
  return (
    technology === 'JavaScript' && command.reports === 'stdout' && command.format === 'junit-xml'
  );
}

function hasPlaywrightSpecBelow(paths: readonly string[], configPath: string): boolean {
  const dir = posix.dirname(configPath);
  return paths.some(
    (candidate) =>
      candidate !== configPath &&
      !SUITE_IGNORED.test(candidate) &&
      isWithin(posix.dirname(candidate), dir) &&
      !PLAYWRIGHT_CONFIG.test(candidate) &&
      (JS_TEST_NAME.test(candidate) ||
        (/(?:^|\/)(?:tests?|e2e|playwright|specs?)\//iu.test(candidate) && JS_EXT.test(candidate))),
  );
}

/**
 * Titles of Tier 1 unconfigured suites detectable purely from tracked `paths` (used by
 * `findProjects` only when zero supported technology presets matched the repository).
 */
export function standaloneSuiteTitles(paths: readonly string[]): readonly string[] {
  const titles: string[] = [];
  const add = (title: string) => {
    if (!titles.includes(title)) titles.push(title);
  };
  const luaProject = hasLuaProject(paths);
  for (const path of paths) {
    if (SUITE_IGNORED.test(path)) continue;
    if (/\.bats$/u.test(path)) add('Bats');
    else if (/_test\.rego$/u.test(path)) add('OPA Rego');
    else if (/\.tests\.ps1$/iu.test(path)) add('Pester');
    else if (/_spec\.lua$/u.test(path) || (/_spec\.yaml$/u.test(path) && luaProject)) add('Lua');
    else if (/_spec\.sh$/u.test(path)) add('ShellSpec');
    else if (/\.robot$/u.test(path)) add('Robot Framework');
    else if (/_test\.exs$/u.test(path)) add('Elixir');
    else if (
      CYPRESS_FILE.test(path) ||
      (CYPRESS_FOLDER_FILE.test(path) && !CYPRESS_SUPPORT.test(path))
    )
      add('Cypress');
    else if (
      (PLAYWRIGHT_CONFIG.test(path) && hasPlaywrightSpecBelow(paths, path)) ||
      PLAYWRIGHT_FOLDER_SPEC.test(path)
    )
      add('Playwright');
    else if (K6_FILE.test(path) || K6_FOLDER_FILE.test(path)) add('k6');
  }
  return titles;
}

/** Directories containing a `go.mod` file (used to enforce Go module boundaries). */
function markerFolders(paths: readonly string[], fileName: string): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const path of paths) {
    if (posix.basename(path) === fileName) dirs.add(posix.dirname(path));
  }
  return dirs;
}

function nearestMarkerFolder(folder: string, dirs: ReadonlySet<string>): string | null {
  let current = folder;
  while (true) {
    if (dirs.has(current)) return current;
    if (current === '.' || !current.includes('/')) return dirs.has('.') ? '.' : null;
    current = posix.dirname(current);
  }
}

/** Whether a planned Java or Kotlin command's report places cover `folder`. */
function javaCommandCoversFolder(
  command: PresetCommand,
  folder: string,
  pomDirs: ReadonlySet<string>,
): boolean {
  const cwd = command.cwd ?? '.';
  if (!isWithin(folder, cwd)) return false;
  if (command.reports === 'stdout') return true;
  const rel = cwd === '.' ? folder : folder === cwd ? '.' : folder.slice(cwd.length + 1);
  for (const place of command.reports) {
    if (place.optional) continue;
    const files = place.files;
    if (files.startsWith('**/') || files.startsWith('{module}/')) {
      const excluded = (place.modules ?? [])
        .filter((entry) => entry.startsWith('!'))
        .map((entry) => entry.slice(1));
      if (!excluded.some((mod) => isWithin(rel, mod))) return true;
      continue;
    }
    const marker = /(?:^|\/)(?:target|build)\//u.exec(files);
    if (marker === null) return true;
    const mod = marker.index === 0 ? '.' : files.slice(0, marker.index);
    const modRepo = cwd === '.' ? mod : posix.join(cwd, mod);
    if (mod === '.') {
      const owner = nearestMarkerFolder(folder, pomDirs);
      if (owner === null || owner === cwd) return true;
    } else if (isWithin(folder, modRepo)) {
      return true;
    }
  }
  return false;
}

/** Whether `technology` tests in `folder` are already covered by a command, `notRun`, or `withoutTests`. */
function isTechnologyCovered(
  folder: string,
  technology: string,
  observed: readonly ObservedPreset[],
  notRun: readonly AccountNotRun[],
  goModDirs: ReadonlySet<string>,
  pomDirs: ReadonlySet<string>,
): boolean {
  if (
    notRun.some((entry) => {
      if (entry.technology !== technology || !isWithin(folder, entry.folder)) return false;
      if (technology === 'Go' && entry.folder === '.' && posix.basename(entry.file) !== 'go.work') {
        const owner = nearestMarkerFolder(folder, goModDirs);
        return owner === null || owner === '.';
      }
      return true;
    })
  ) {
    return true;
  }
  for (const obs of observed) {
    if (obs.technology !== technology) continue;
    if (obs.withoutTests.some((empty) => isWithin(folder, empty))) return true;
    for (const command of obs.commands) {
      if (technology === 'Go') {
        const goDir = goCommandDir(command);
        if (!isWithin(folder, goDir)) continue;
        const owner = nearestMarkerFolder(folder, goModDirs);
        if (owner === null || owner === goDir) return true;
        continue;
      }
      const cwd = command.cwd ?? '.';
      if (!isWithin(folder, cwd)) continue;
      if (technology === 'Java or Kotlin') {
        if (javaCommandCoversFolder(command, folder, pomDirs)) return true;
      } else {
        return true;
      }
    }
    // A `.NET` preset audits every `.csproj`/`.fsproj`/`.vbproj` below its root (including helper
    // libraries inside `test/` that have no test SDK).
    if (technology === '.NET' && obs.commands.length > 0 && isWithin(folder, obs.folder)) {
      return true;
    }
  }
  // Scala `sbt` also runs `.java` files inside `src/test/java` when Scala runs in an ancestor folder.
  if (technology === 'Java or Kotlin') {
    for (const obs of observed) {
      if (
        obs.technology === 'Scala' &&
        obs.commands.some((command) => isWithin(folder, command.cwd ?? '.'))
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Subfolders inside an already-covered `test/` folder that look like a vendored third-party copy. */
function vendoredSubfoldersIn(
  outerFolder: string,
  folderPaths: readonly string[],
): readonly string[] {
  const markers = new Set<string>();
  for (const path of folderPaths) {
    const base = posix.basename(path).toLowerCase();
    if (
      base === '.gitignore' ||
      base === '.gitattributes' ||
      base === 'license' ||
      base === 'license.txt' ||
      base === 'license.md' ||
      base === 'readme.md' ||
      base === 'readme.txt'
    ) {
      const dir = posix.dirname(path);
      if (dir !== outerFolder && dir.startsWith(`${outerFolder}/`)) markers.add(dir);
    }
  }
  return [...markers];
}

function shebangTechnology(path: string, read: (path: string) => string | null): string | null {
  const base = posix.basename(path);
  if (base.startsWith('.') || base.includes('.')) return null;
  if (
    /^(?:makefile|dockerfile|readme|license|copying|notice|cmakelists|rakefile|gemfile|procfile)$/iu.test(
      base,
    )
  )
    return null;
  const text = read(path);
  if (text === null || !text.startsWith('#!')) return null;
  const firstLine = text.slice(0, Math.min(text.length, 160)).split(/\r?\n/u)[0]!;
  if (/\b(?:sh|bash|zsh|dash|ksh|ash)\b/u.test(firstLine)) return 'Shell';
  if (/\bpython\d*(?:\.\d+)?\b/u.test(firstLine)) return 'Python';
  if (/\bruby\b/u.test(firstLine)) return 'Ruby';
  if (/\b(?:node|deno|bun)\b/u.test(firstLine)) return 'JavaScript';
  if (/\bperl\b/u.test(firstLine)) return 'Perl';
  if (/\bpwsh\b/u.test(firstLine)) return 'PowerShell';
  return 'Other';
}

function fileTechnology(path: string, read: (path: string) => string | null): string | null {
  const explicit = explicitTestTechnology(path);
  if (explicit !== null) return explicit;
  const base = posix.basename(path);
  if (NON_CODE_FILE.test(base) || HELPER_BASENAME.test(base)) return null;
  const ext = posix.extname(base).toLowerCase();
  if (ext.length > 0) return EXTENSION_TECHNOLOGY[ext] ?? null;
  return shebangTechnology(path, read);
}

/**
 * Unified end-of-presets repository test account.
 * Returns additional `notRun` entries for every accountable test folder not already covered by a
 * planned command or already named in `notRun` / `withoutTests`.
 */
export function accountForRepositoryTests({
  paths,
  read,
  observed,
  notRun,
  standaloneOnly = false,
}: RepositoryTestAccountInput): readonly AccountNotRun[] {
  const added: AccountNotRun[] = [];
  const claimedFiles = new Set<string>();
  const emittedKeys = new Set<string>();

  const emit = (entry: AccountNotRun, claimPath?: string) => {
    const key = `${entry.technology}\0${entry.folder}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    added.push(entry);
    if (claimPath) claimedFiles.add(claimPath);
  };

  // --- Tier 1: Named external / unconfigured test suites ---
  const luaProject = hasLuaProject(paths);

  // 1a. Simple suffix-matched suites (one line per folder, preserving existing ordering).
  const suffixSuites: readonly {
    readonly technology: string;
    readonly match: (path: string) => boolean;
    readonly reason: string;
    readonly toolPattern: RegExp;
    readonly extraCheck?: (path: string) => boolean;
  }[] = [
    {
      technology: 'Bats',
      match: (path) => /\.bats$/u.test(path),
      reason: 'has Bats shell tests (Temrax has no preset for Bats yet)',
      toolPattern: /\bbats\b/u,
    },
    {
      technology: 'OPA Rego',
      match: (path) => /_test\.rego$/u.test(path),
      reason: 'has OPA Rego tests (Temrax has no preset for OPA Rego yet)',
      toolPattern: /\bopa\b/u,
    },
    {
      technology: 'Pester',
      match: (path) => /\.tests\.ps1$/iu.test(path),
      reason: 'has Pester PowerShell tests (Temrax has no preset for Pester yet)',
      toolPattern: /\b(?:pwsh|powershell|pester)\b/iu,
    },
    {
      technology: 'Lua',
      match: (path) => /_spec\.lua$/u.test(path) || (/_spec\.yaml$/u.test(path) && luaProject),
      reason: 'has Lua tests (busted/specl; Temrax has no preset for Lua yet)',
      toolPattern: /\b(?:busted|specl|lua)\b/u,
    },
    {
      technology: 'ShellSpec',
      match: (path) => /_spec\.sh$/u.test(path),
      reason: 'has ShellSpec shell tests (Temrax has no preset for ShellSpec yet)',
      toolPattern: /\bshellspec\b/u,
    },
    {
      technology: 'Robot Framework',
      match: (path) => /\.robot$/u.test(path),
      reason: 'has Robot Framework tests (Temrax has no preset for Robot Framework yet)',
      toolPattern: /\brobot\b/u,
      extraCheck: (path) => isRobotTestSuite(path, read),
    },
  ];

  for (const suite of suffixSuites) {
    for (const path of paths) {
      if (SUITE_IGNORED.test(path) || !suite.match(path)) continue;
      if (suite.extraCheck && !suite.extraCheck(path)) continue;
      claimedFiles.add(path);
      const folder = posix.dirname(path);
      if (
        commandCoversTool(
          observed,
          folder,
          (command) =>
            suite.toolPattern.test(command.tool) ||
            (command.args?.some((arg) => suite.toolPattern.test(arg)) ?? false),
        ) ||
        notRunMentions(notRun, folder, suite.technology)
      ) {
        continue;
      }
      emit({ technology: suite.technology, folder, file: path, reason: suite.reason });
    }
  }

  // 1b. Elixir (`*_test.exs`) not already covered by `mix` or named by the Elixir preset.
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || !/_test\.exs$/u.test(path)) continue;
    claimedFiles.add(path);
    const folder = posix.dirname(path);
    const coveredByMix = commandCoversTool(observed, folder, (command) => command.tool === 'mix');
    const namedByElixirPreset = notRun.some(
      (entry) =>
        entry.technology === 'Elixir' &&
        isWithin(folder, entry.folder) &&
        /(?:^|\/)test(?:\/|$)/u.test(
          entry.folder === '.' ? folder : folder.slice(entry.folder.length + 1),
        ),
    );
    if (coveredByMix || namedByElixirPreset) continue;
    emit({
      technology: 'Elixir',
      folder,
      file: path,
      reason: 'has Elixir ExUnit tests that no configured command runs',
    });
  }

  // 1c. Cypress (`cypress.config.*` with specs, `*.cy.*`, or `cypress/{e2e,integration,component,tests,features}/**`).
  const cypressConfigFolders: string[] = [];
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || !CYPRESS_CONFIG.test(path)) continue;
    const dir = posix.dirname(path);
    const hasSpec = paths.some(
      (candidate) =>
        candidate !== path &&
        !SUITE_IGNORED.test(candidate) &&
        isWithin(posix.dirname(candidate), dir) &&
        !CYPRESS_SUPPORT.test(candidate) &&
        (CYPRESS_FILE.test(candidate) || CYPRESS_FOLDER_FILE.test(candidate)),
    );
    if (!hasSpec) continue;
    cypressConfigFolders.push(dir);
    claimedFiles.add(path);
    const covered =
      commandCoversTool(
        observed,
        dir,
        (command) =>
          /\bcypress\b/iu.test(command.tool) ||
          (command.args?.some((arg) => /\bcypress\b/iu.test(arg)) ?? false),
      ) || notRunMentions(notRun, dir, 'Cypress', /\bcypress\b/iu);
    if (!covered) {
      emit(
        {
          technology: 'Cypress',
          folder: dir,
          file: path,
          reason: 'has Cypress browser tests (Temrax has no preset for Cypress yet)',
        },
        path,
      );
    }
  }
  for (const path of paths) {
    if (SUITE_IGNORED.test(path)) continue;
    const dir = posix.dirname(path);
    if (
      cypressConfigFolders.some((cfgDir) => isWithin(dir, cfgDir)) &&
      (CYPRESS_FILE.test(path) || CYPRESS_ANY_FILE.test(path))
    ) {
      claimedFiles.add(path);
      continue;
    }
    let folder: string | null = null;
    const folderMatch = CYPRESS_FOLDER_FILE.exec(path);
    if (folderMatch && !CYPRESS_SUPPORT.test(path)) {
      folder = folderMatch[1] ? `${folderMatch[1]}/${folderMatch[2]}` : folderMatch[2]!;
    } else if (CYPRESS_FILE.test(path)) {
      folder = dir;
    }
    if (folder === null) continue;
    claimedFiles.add(path);
    const covered =
      commandCoversTool(
        observed,
        folder,
        (command) =>
          /\bcypress\b/iu.test(command.tool) ||
          (command.args?.some((arg) => /\bcypress\b/iu.test(arg)) ?? false),
      ) || notRunMentions(notRun, folder, 'Cypress', /\bcypress\b/iu);
    if (covered) continue;
    emit(
      {
        technology: 'Cypress',
        folder,
        file: path,
        reason: 'has Cypress browser tests (Temrax has no preset for Cypress yet)',
      },
      path,
    );
  }

  // 1d. Playwright (`playwright.config.*` + specs, `playwright/*.spec.*`, or `@playwright/test` imports).
  const playwrightConfigFolders: string[] = [];
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || !PLAYWRIGHT_CONFIG.test(path)) continue;
    if (!hasPlaywrightSpecBelow(paths, path)) continue;
    const dir = posix.dirname(path);
    playwrightConfigFolders.push(dir);
    const covered =
      commandCoversTool(observed, dir, isPlaywrightCommand) ||
      notRunMentions(notRun, dir, 'Playwright', /\bplaywright\b/iu);
    if (!covered) {
      emit(
        {
          technology: 'Playwright',
          folder: dir,
          file: path,
          reason: 'has Playwright browser tests that no configured command runs',
        },
        path,
      );
    }
  }
  const checkedPlaywrightFolders = new Set<string>();
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || !JS_TEST_NAME.test(path)) continue;
    const dir = posix.dirname(path);
    if (playwrightConfigFolders.some((cfgDir) => isWithin(dir, cfgDir))) {
      claimedFiles.add(path);
      continue;
    }
    const pwFolderMatch = /^(?:(.*)\/)?(playwright)\//u.exec(path);
    if (pwFolderMatch && PLAYWRIGHT_FOLDER_SPEC.test(path)) {
      const folder = pwFolderMatch[1] ? `${pwFolderMatch[1]}/playwright` : 'playwright';
      claimedFiles.add(path);
      const covered =
        commandCoversTool(observed, folder, isPlaywrightCommand) ||
        notRunMentions(notRun, folder, 'Playwright', /\bplaywright\b/iu);
      if (!covered) {
        emit(
          {
            technology: 'Playwright',
            folder,
            file: path,
            reason: 'has Playwright browser tests that no configured command runs',
          },
          path,
        );
      }
      continue;
    }
    if (checkedPlaywrightFolders.has(dir)) continue;
    if (
      commandCoversTool(observed, dir, isPlaywrightCommand) ||
      notRunMentions(notRun, dir, 'Playwright', /\bplaywright\b/iu)
    ) {
      checkedPlaywrightFolders.add(dir);
      continue;
    }
    const text = read(path);
    if (text !== null && PLAYWRIGHT_IMPORT.test(stripJsComments(text))) {
      claimedFiles.add(path);
      checkedPlaywrightFolders.add(dir);
      emit(
        {
          technology: 'Playwright',
          folder: dir,
          file: path,
          reason: 'has Playwright browser tests that no configured command runs',
        },
        path,
      );
    }
  }

  // 1e. k6 (`*.k6.{js,ts}`, `k6/**/*.{js,ts}`, or `.js`/`.ts` in test/perf/load folders importing `k6`).
  const k6FolderFiles = new Map<string, string[]>();
  const k6DirectFiles: { readonly folder: string; readonly file: string }[] = [];
  const checkedK6Folders = new Set<string>();
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || !JS_SCRIPT_EXT.test(path)) continue;
    const folderMatch = K6_FOLDER_FILE.exec(path);
    if (folderMatch) {
      const folder = folderMatch[1] ? `${folderMatch[1]}/k6` : 'k6';
      claimedFiles.add(path);
      const list = k6FolderFiles.get(folder) ?? [];
      list.push(path);
      k6FolderFiles.set(folder, list);
      continue;
    }
    if (K6_FILE.test(path)) {
      claimedFiles.add(path);
      k6DirectFiles.push({ folder: posix.dirname(path), file: path });
      continue;
    }
    if (!K6_CANDIDATE_FOLDER.test(path)) continue;
    const dir = posix.dirname(path);
    if (checkedK6Folders.has(dir)) continue;
    const text = read(path);
    if (text !== null && K6_IMPORT.test(stripJsComments(text))) {
      claimedFiles.add(path);
      checkedK6Folders.add(dir);
      k6DirectFiles.push({ folder: dir, file: path });
    }
  }
  const emitK6 = (folder: string, file: string) => {
    const covered =
      commandCoversTool(
        observed,
        folder,
        (command) => command.tool === 'k6' || (command.args?.some((arg) => arg === 'k6') ?? false),
      ) || notRunMentions(notRun, folder, 'k6', /\bk6\b/iu);
    if (covered) return;
    emit(
      {
        technology: 'k6',
        folder,
        file,
        reason: 'has k6 load tests (Temrax has no preset for k6 yet)',
      },
      file,
    );
  };
  for (const [folder, files] of [...k6FolderFiles.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const preferred =
      files.find((file) => {
        const text = read(file);
        return text !== null && K6_IMPORT.test(stripJsComments(text));
      }) ?? files[0]!;
    emitK6(folder, preferred);
  }
  for (const { folder, file } of k6DirectFiles) emitK6(folder, file);

  if (standaloneOnly) return added;

  // --- Tier 2: Generic `tests/` and `test/` folders with files that no command runs ---
  const goModDirs = markerFolders(paths, 'go.mod');
  const pomDirs = markerFolders(paths, 'pom.xml');
  const byOuterFolder = new Map<string, string[]>();
  for (const path of paths) {
    if (GENERIC_IGNORED.test(path)) continue;
    const folder = outermostTestFolder(path);
    if (folder === null) continue;
    const list = byOuterFolder.get(folder) ?? [];
    list.push(path);
    byOuterFolder.set(folder, list);
  }

  for (const [outerFolder, folderPaths] of [...byOuterFolder.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const remaining = folderPaths.filter((path) => !claimedFiles.has(path));
    if (remaining.length === 0) continue;

    // Collect all recognized technologies inside this outermost `test`/`tests` folder.
    const candidates: {
      readonly path: string;
      readonly technology: string;
      readonly explicit: boolean;
    }[] = [];
    for (const path of remaining) {
      const explicitTech = explicitTestTechnology(path);
      const tech = explicitTech ?? fileTechnology(path, read);
      if (tech === null) continue;
      candidates.push({ path, technology: tech, explicit: explicitTech !== null });
    }
    if (candidates.length === 0) continue;

    const currentNotRun = [...notRun, ...added];
    const coveredTechs = new Set<string>();
    for (const { technology } of candidates) {
      if (
        !coveredTechs.has(technology) &&
        isTechnologyCovered(outerFolder, technology, observed, currentNotRun, goModDirs, pomDirs)
      ) {
        coveredTechs.add(technology);
      }
    }

    if (coveredTechs.size === 0) {
      // No command, `notRun`, or `withoutTests` covers this `test`/`tests` folder at all.
      const sample = candidates.find((item) => item.explicit) ?? candidates[0]!;
      emit({
        technology: sample.technology,
        folder: outerFolder,
        file: sample.path,
        reason: `is in "${outerFolder}" and no configured command runs it`,
      });
      continue;
    }

    // The folder itself is covered by at least one command (e.g. `tests/` in cJSON or `test/` in
    // bottle). Only report unmistakable foreign-language test files outside vendored subtrees.
    const vendored = vendoredSubfoldersIn(outerFolder, folderPaths);
    const foreignByDir = new Map<string, { readonly path: string; readonly technology: string }>();
    for (const item of candidates) {
      if (!item.explicit || coveredTechs.has(item.technology)) continue;
      const dir = posix.dirname(item.path);
      if (vendored.some((vendorDir) => isWithin(dir, vendorDir))) continue;
      if (isTechnologyCovered(dir, item.technology, observed, currentNotRun, goModDirs, pomDirs)) {
        continue;
      }
      const key = `${item.technology}\0${dir}`;
      if (!foreignByDir.has(key)) foreignByDir.set(key, item);
    }
    for (const [key, item] of [...foreignByDir.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const dir = key.slice(key.indexOf('\0') + 1);
      emit({
        technology: item.technology,
        folder: dir,
        file: item.path,
        reason: `is in "${dir}" and no configured command runs it`,
      });
    }
  }

  return added;
}
