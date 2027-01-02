// End-of-presets repository test account: after every technology preset runs, lists every
// remaining test-like suite or folder in the repository (by file name, folder, and minimal content
// checks for Playwright/k6/Robot) so nothing vanishes silently without a command, a `notRun` line,
// or a `withoutTests` entry. Keeps ordinary single-technology repositories quiet.
import { posix } from 'node:path';
import { commandWords } from '../commands/command-line.ts';
import {
  findExcludedPhpUnitGroups,
  findNestedTestFolderPackages,
  findXcodeGenSuites,
  isNodeTestFile,
  isWithin,
  jsCommandCoversFile,
  markerFolders,
  nearestMarkerFolder,
  notRunCoversFile,
  parsePhpUnitConfig,
  phpCommandCoversFile,
  readJsWorkspaces,
  readPlaywrightTestDirs,
  refusedPresetCoversFile,
  stripJsComments,
  type AccountCoverageContext,
  type AccountNotRun,
  type JsWorkspaceInfo,
  type ObservedPreset,
  type PhpUnitConfigInfo,
  type RefusedPreset,
} from './account-coverage.ts';
import { isDefaultPythonFile, pytestPathFilter } from './python.ts';
import type { PresetCommand } from './types.ts';

export type { AccountNotRun, ObservedPreset, RefusedPreset };

export interface RepositoryTestAccountInput {
  /** All tracked paths in the repository, sorted. */
  readonly paths: readonly string[];
  /** Safe reader rooted at the repository root. */
  readonly read: (path: string) => string | null;
  /** Every preset that ran before the account. */
  readonly observed: readonly ObservedPreset[];
  /** `notRun` entries already emitted by presets. */
  readonly notRun: readonly AccountNotRun[];
  /** Presets that refused during setup (so their own project is not duplicated when Rule 1 keeps exit 0). */
  readonly refusedPresets?: readonly RefusedPreset[];
  /** When true, only Tier 1 named suites are accounted for (standalone repos with no supported preset). */
  readonly standaloneOnly?: boolean;
}

// Paths ignored when scanning for Tier 1 named external suites (matches main's ignore list plus
// `.git` and `examples?`; keeps tracked `build/`, `bin/`, `target/`, `dist/`, `out/`, `obj/`
// visible for Bats/Pester/Rego/etc.).
const SUITE_IGNORED =
  /(?:^|\/)(?:\.git|\.?venv|node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs)\//u;

// Paths ignored when scanning for Tier 2 generic test folders and standalone unmistakable test files.
const GENERIC_IGNORED =
  /(?:^|\/)(?:\.git|\.github|\.?venv|node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs|_?templates?|__snapshots__|__fixtures__|__mocks__|bin|obj|target|build|dist|out|src\/main)\//iu;

const TEST_FOLDER_NAME = /^(?:tests?|specs?|e2e|integration|it|acceptance|features)$/iu;
const ANY_ENDING_TEST_FOLDER = /^(?:tests?|e2e)$/iu;
const LOCALE_PARENT = /^(?:i18n|l10n|locales?|langs?|languages?|translations?|messages?)$/iu;
const TEST_DATA_SEGMENT =
  /^(?:resources|data|assets|golden|snapshots|__snapshots__|__fixtures__|__mocks__)$/iu;
const OUTSIDE_HELPER_STEM = /^test_(?:utils?|helpers?|support|data|settings|config|base)\.[^/]+$/iu;
const OUTSIDE_DATA_TEST_NAME = /(?:_test\.(?:sql|ya?ml)|^test[-_].*\.sql)$/iu;

const JS_EXT = /\.[cm]?[jt]sx?$/u;
const JS_SCRIPT_EXT = /\.[cm]?[jt]s$/u;
const JS_TEST_NAME = /\.(?:spec|test)(?:-d)?\.[cm]?[jt]sx?$/u;
const SHELL_INTEGRATION_TEST =
  /(?:^|\/)(?:integration|e2e|smoke|acceptance)(?:[-_][^/]*\.(?:sh|bash)|(?:[-_][^/]*)?\/run\.(?:sh|bash))$/iu;
const JS_CHECK_TEST_NAME = /_check\.[cm]?[jt]s$/u;
const ZIG_TEST_DECL = /(?:^|\n)[ \t]*test\s+(?:"[^"]*"|\{)/u;
const JS_TEST_DECLARATION =
  /(?<![.\w$])(?:test|it|describe|suite|context|specify)\s*(?:\.\w+\s*)*\(/u;
const JS_HELPER_DIR_SEGMENT = /^(?:utils?|helpers?|support)$/iu;
const JS_TEST_IMPORT =
  /(?:^|[\s;])(?:import\b[^;\n]*?\bfrom\s*|import\s*|require\s*\(\s*)['"](?:node:test|vitest|@jest\/globals|mocha|ava|tap|uvu|tape|qunit|@playwright\/test)['"]/mu;
const JS_HELPER_MODULE =
  /(?:^|[\s;])(?:export\s+(?:default\s+|async\s+)?(?:function|const|let|var|class|type|interface)\b|module\.exports\b|exports\.\w+\s*=)/mu;
const TOWNCRIER_DIR = /(?:^|\/)changelog\.d\//iu;
const GHERKIN_HEADER =
  /^\s*(?:#\s*language\s*:|(?:Feature|Ability|Business Need|Rule|Scenario|Scenario Outline|Scenario Template|Background|Funktion|Funktionalität|Fonctionnalité|Característica|Funzionalità|Funktionalitet|Funcionalidade|Функция|機能|功能)\s*:)/imu;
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
const K6_CANDIDATE_FOLDER =
  /(?:^|\/)(?:tests?|specs?|perf|performance|load|loadtests?|bench|benchmarks|stress|e2e|integration|it|acceptance|scripts|k6[-_]?tests?)\//iu;
const K6_IMPORT =
  /(?:^|[\s;])(?:import\b[^;\n]*?\bfrom\s*|import\s*|require\s*\(\s*)['"]k6(?:\/[^'"]*)?['"]/mu;

function outermostTestFolder(path: string): string | null {
  const parts = path.split('/');
  // File must be inside the test folder, not named like the folder itself.
  for (let i = 0; i < parts.length - 1; i += 1) {
    const segment = parts[i]!;
    if (!TEST_FOLDER_NAME.test(segment)) continue;
    const lower = segment.toLowerCase();
    // `locales/it/`, `i18n/it/`, etc. hold Italian translations, not integration tests.
    if (lower === 'it' && i > 0 && LOCALE_PARENT.test(parts[i - 1]!)) continue;
    // `src/test/`, `src/tests/`, `src/it/`, `src/spec/`, `src/e2e/`, `src/integration/`,
    // `src/acceptance/` are standard test folders, whereas a namespace deeper inside
    // `src/<pkg>/Test/` (for example PHP `src/Monolog/Test/`) or `src/features/` is library code.
    const srcIndex = parts.lastIndexOf('src', i - 1);
    if (srcIndex >= 0 && (srcIndex < i - 1 || lower === 'features')) return null;
    return parts.slice(0, i + 1).join('/');
  }
  return null;
}

/** Data/resource/snapshot subtrees below a test folder hold fixtures, not executable tests. */
function isTestDataPath(path: string): boolean {
  const outer = outermostTestFolder(path);
  if (outer === null) return false;
  const rel = path.slice(outer.length + 1);
  const dirParts = rel.split('/').slice(0, -1);
  return dirParts.some((part) => TEST_DATA_SEGMENT.test(part));
}

function goCommandDir(command: PresetCommand): string {
  const base = command.cwd ?? '.';
  const args = command.args ?? [];
  if (args[0] === '-C' && args[1]) return posix.join(base, args[1]);
  return base;
}

const HELPER_BASENAME =
  /^(?:conftest|__init__|test_helper|spec_helper|setup|teardown|helper|helpers|common|util|utils|bootstrap|mod|lib|types|constants|config|fixtures?|mocks?|fakes?|stubs?|data|index)\.[^/]+$|\.config\.[cm]?[jt]s$/iu;

const NON_CODE_FILE = /\.(?:d\.[cm]?ts|h|hpp|hh|hxx)$/iu;

const NON_TEST_BASENAME =
  /^(?:makefile|dockerfile|readme|license|copying|notice|cmakelists|rakefile|gemfile|procfile|gradlew|mvnw|justfile|vagrantfile|brewfile)(?:\.[^/]+)?$/iu;

// Extensions that cannot be test files in an uncovered test folder (docs, text, media, binaries,
// build metadata, and plain non-YAML config/data files).
const NON_TEST_EXT = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.rst',
  '.adoc',
  '.txt',
  '.rtf',
  '.pdf',
  '.doc',
  '.docx',
  '.csv',
  '.tsv',
  '.log',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.avif',
  '.heic',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.webm',
  '.mov',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.jar',
  '.war',
  '.wasm',
  '.so',
  '.dll',
  '.dylib',
  '.exe',
  '.o',
  '.a',
  '.class',
  '.pyc',
  '.map',
  '.lock',
  '.snap',
  '.golden',
  '.pem',
  '.crt',
  '.key',
  '.p12',
  '.der',
  '.json',
  '.jsonc',
  '.xml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.properties',
  '.env',
  '.cmake',
  '.in',
  '.am',
  '.ac',
  '.m4',
  '.mk',
  '.csproj',
  '.fsproj',
  '.vbproj',
  '.sln',
  '.slnx',
  '.props',
  '.targets',
  '.vcxproj',
  '.robot',
]);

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
  '.zig': 'Zig',
};

function hasJsTestDeclaration(path: string, read: (path: string) => string | null): boolean {
  const text = read(path);
  if (text === null || text.trim().length === 0) return false;
  return JS_TEST_DECLARATION.test(stripJsComments(text));
}

function hasJsTestImport(path: string, read: (path: string) => string | null): boolean {
  const text = read(path);
  if (text === null || text.trim().length === 0) return false;
  return JS_TEST_IMPORT.test(stripJsComments(text));
}

function isJsHelperOnly(path: string, read: (path: string) => string | null): boolean {
  const text = read(path);
  if (text === null || text.trim().length === 0) return false;
  const code = stripJsComments(text);
  if (JS_TEST_DECLARATION.test(code) || JS_TEST_IMPORT.test(code)) return false;
  return JS_HELPER_MODULE.test(code);
}

function phpBraceEnd(code: string, openBrace: number): number {
  let depth = 0;
  for (let i = openBrace; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return code.length;
}

function isPhpTraitOnly(path: string, read: (path: string) => string | null): boolean {
  const text = read(path);
  if (text === null) return false;
  // Preserve character offsets so raw PHPDoc `@test` annotations align with comment-stripped class bodies.
  const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#(?!\[)[^\n]*/gu, (match) =>
    match.replace(/[^\n]/gu, ' '),
  );
  if (!/^\s*trait\s+[A-Za-z_]\w*\b/mu.test(code)) return false;
  const classes = [
    ...code.matchAll(
      /(?:^|[;{}\]])\s*(?:(?:final|abstract|readonly)\s+)*class\s+(?!(?:extends|implements)\b)([A-Za-z_]\w*)([^{;]*)\{/gmu,
    ),
  ];
  if (classes.length === 0) return true;
  const stem = posix.basename(path, posix.extname(path));
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  if (!new RegExp(`^\\s*trait\\s+${escaped}\\b`, 'mu').test(code)) return false;
  for (const match of classes) {
    const name = match[1]!;
    const header = match[2]!;
    const openBrace = match.index! + match[0].length - 1;
    const closeBrace = phpBraceEnd(code, openBrace);
    const body = code.slice(openBrace + 1, closeBrace);
    const rawBody = text.slice(openBrace + 1, closeBrace);
    if (
      name === stem ||
      /Test$/u.test(name) ||
      /\bextends\s+[\\A-Za-z0-9_]*(?:TestCase|Test)\b/u.test(header) ||
      /\bfunction\s+test[A-Za-z0-9_]*\s*\(/iu.test(body) ||
      /#\[[^\]]*\bTest\b/u.test(body) ||
      /\*\s*@test\b/iu.test(rawBody)
    ) {
      return false;
    }
  }
  return true;
}

function isGherkinFeature(path: string, read: (path: string) => string | null): boolean {
  if (TOWNCRIER_DIR.test(path)) return false;
  const text = read(path);
  if (text === null || text.trim().length === 0) return true;
  return GHERKIN_HEADER.test(text);
}

/**
 * Filenames that unmistakably name a test file in their language (used to prioritize sample files
 * and to catch foreign-language test files placed inside an already-covered `test/` folder).
 */
function explicitTestTechnology(
  path: string,
  read: (path: string) => string | null,
): string | null {
  const base = posix.basename(path);
  const namedJsTest =
    JS_TEST_NAME.test(base) ||
    (JS_SCRIPT_EXT.test(base) &&
      (isNodeTestFile(base) ||
        (/^test_[^/]+\.[cm]?[jt]s$/u.test(base) &&
          !HELPER_BASENAME.test(base) &&
          !OUTSIDE_HELPER_STEM.test(base))));
  if (namedJsTest) return 'JavaScript';
  if (/(?:^|\/)__tests__\//u.test(path) && JS_EXT.test(base) && !NON_CODE_FILE.test(base)) {
    if (hasJsTestDeclaration(path, read) || hasJsTestImport(path, read)) return 'JavaScript';
    const underTests = path.slice(path.lastIndexOf('__tests__/') + '__tests__/'.length);
    const inHelperDir = underTests
      .split('/')
      .slice(0, -1)
      .some((segment) => JS_HELPER_DIR_SEGMENT.test(segment));
    return HELPER_BASENAME.test(base) || inHelperDir || isJsHelperOnly(path, read)
      ? null
      : 'JavaScript';
  }
  if (HELPER_BASENAME.test(base)) return null;
  if (isDefaultPythonFile(base)) return 'Python';
  if (/_test\.go$/u.test(base)) return 'Go';
  if (
    /(?:(?:Test|Tests|IT)\.(?:java|kt|kts|groovy)|Spec\.(?:kt|groovy))$/u.test(base) ||
    (/^Test[A-Z0-9_].*\.java$/u.test(base) &&
      !/^Test(?:Helper|Helpers|Util|Utils|Support|Base|Abstract|Fixture|Fixtures|Data|Constants|Mock|Stub|Fake|Case|SuiteBase).*\.java$/u.test(
        base,
      ))
  )
    return 'Java or Kotlin';
  if (/(?:Test|Tests|Spec|Suite)\.scala$/u.test(base)) return 'Scala';
  if (/(?:Test|Tests|Spec)\.(?:cs|fs|vb)$/u.test(base)) return '.NET';
  if (/^.+Tests?\.php$/u.test(base)) return isPhpTraitOnly(path, read) ? null : 'PHP';
  if (/(?:_test|_spec)\.rb$/u.test(base)) return 'Ruby';
  if (/_test\.rs$/u.test(base)) return 'Rust';
  if (/_test\.dart$/u.test(base)) return 'Dart or Flutter';
  if (/(?:Test|Tests)\.swift$/u.test(base)) return 'Swift';
  if (
    /^(?:test[-_].+|.+[-_]test)\.(?:sh|bash)$/u.test(base) &&
    !/^test[-_](?:utils?|helpers?|support|data|settings|config|base|common|env|mocks?)\.(?:sh|bash)$/iu.test(
      base,
    )
  ) {
    return 'Shell';
  }
  if (
    /^(?:test|test[-_].*|.*[-_]test)\.ps1$/u.test(base) &&
    !/^test[-_](?:utils?|helpers?|support|data|settings|config|base|common|env|mocks?)\.ps1$/iu.test(
      base,
    )
  ) {
    return 'PowerShell';
  }
  if (/\.t$/u.test(base)) return 'Perl';
  if (
    /(?:_test\.(?:zig|nim|jl|r|erl|clj|hs|ml|gleam|yaml|yml|sql|el)|^test[-_].*\.(?:R|r|jl|nim|el|gleam|sql)|-test\.el$|_spec\.cr$|\.tftest\.hcl$|_SUITE\.erl$|^(?:runtests\.jl|Spec\.hs)|Spec\.hs)$/u.test(
      base,
    )
  )
    return 'Other';
  return null;
}

function isStandaloneShellTestScript(path: string, read: (path: string) => string | null): boolean {
  if (/(?:^|\/)\.[^/]+\//u.test(path)) return false;
  const text = read(path);
  if (text === null) return false;
  const body = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/^\s*#.*$/u, '').trim())
    .filter(Boolean)
    .join('\n');
  if (body.length === 0) return false;
  const hasAssertion =
    /\b(?:assert[_a-z0-9]*|fail(?:ed)?|pass(?:ed)?|grep|diff|cmp)\b|\bcurl\s+[^|\n]*-(?:[A-Za-z]*f|-fail)|\b(?:exit|return)\s+[1-9]\d*\b/iu.test(
      body,
    );
  if (!hasAssertion) return false;
  const delegatesToRunner =
    /\b(?:go\s+test|pytest|cargo\s+(?:test|nextest)|dotnet\s+test|mvn\s+test|gradlew?\b|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|bun\s+test|phpunit|rspec|jest|vitest|mocha)\b/iu.test(
      body,
    );
  return !delegatesToRunner || /\bassert[_a-z0-9]*\b/iu.test(body);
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path)) continue;
    if (/\.bats$/u.test(path)) add('Bats');
    else if (/_test\.rego$/u.test(path)) add('OPA Rego');
    else if (/\.tests\.ps1$/iu.test(path)) add('Pester');
    else if (/_spec\.lua$/u.test(path) || (/_spec\.yaml$/u.test(path) && luaProject)) add('Lua');
    else if (/_spec\.sh$/u.test(path)) add('ShellSpec');
    else if (/\.robot$/u.test(path)) add('Robot Framework');
    else if (/\.feature$/u.test(path) && !TOWNCRIER_DIR.test(path)) add('Gherkin');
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

interface RustWorkspaceInfo {
  readonly members: readonly string[];
  readonly exclude: readonly string[];
}

function globMatchesFolder(folder: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = raw.replace(/^\.\/|\/+$/gu, '');
    if (clean === '.' || clean === '') {
      if (folder === '.') return true;
      continue;
    }
    const regex = new RegExp(
      `^${clean
        .replace(/[\\^$+()[\]{}|.]/gu, '\\$&')
        .replace(/\*\*\//gu, '\x01')
        .replace(/\*\*/gu, '\0')
        .replace(/\*/gu, '[^/]*')
        .replace(/\?/gu, '[^/]')
        .replaceAll('\x01', '(?:.*/)?')
        .replaceAll('\0', '.*')}$`,
      'u',
    );
    if (regex.test(folder)) return true;
  }
  return false;
}

function readTomlSection(text: string, header: string): readonly string[] | null {
  const lines = text.split(/\r?\n/u).map((line) => line.replace(/#.*$/u, '').trim());
  const start = lines.findIndex((line) => line === header);
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('['));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function readTomlStringList(
  section: readonly string[],
  key: string,
  scalar: (value: string) => readonly string[] | null = (value) => [value],
): readonly string[] | null {
  let collecting = false;
  let buf = '';
  for (const line of section) {
    if (!collecting) {
      const m = /^([a-zA-Z0-9_.-]+)\s*=\s*(.*)$/u.exec(line);
      if (m?.[1] !== key) continue;
      const rhs = m[2]!.trim();
      const single = /^(["'])(.+)\1$/u.exec(rhs);
      if (single) return scalar(single[2]!);
      if (!rhs.startsWith('[')) return null;
      collecting = true;
      buf = rhs;
    } else {
      buf += ' ' + line;
    }
    const close = buf.indexOf(']');
    if (close >= 0) {
      const inner = buf.slice(1, close).trim();
      if (!inner) return [];
      const items: string[] = [];
      for (const match of inner.matchAll(/(["'])([^"']+)\1/gu)) items.push(match[2]!);
      return items;
    }
  }
  return null;
}

function readRustWorkspace(
  cwd: string,
  read: (path: string) => string | null,
): RustWorkspaceInfo | null {
  const text = read(cwd === '.' ? 'Cargo.toml' : `${cwd}/Cargo.toml`);
  if (text === null) return null;
  const section = readTomlSection(text, '[workspace]');
  if (section === null) return null;
  const members = readTomlStringList(section, 'members') ?? [];
  const exclude = readTomlStringList(section, 'exclude') ?? [];
  return { members, exclude };
}

function rustWorkspaceIncludes(relOwner: string, ws: RustWorkspaceInfo): boolean {
  if (!globMatchesFolder(relOwner, ws.members)) return false;
  const above = relOwner.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'));
  const excluded =
    above.some((parent) => globMatchesFolder(parent, ws.exclude)) &&
    !ws.members.some((member) => member.replace(/^\.\/|\/+$/gu, '') === relOwner);
  return !excluded;
}

interface CoverageContext extends AccountCoverageContext {
  readonly pythonCovers: (cwd: string, file: string) => boolean;
  readonly rustWorkspace: (cwd: string) => RustWorkspaceInfo | null;
}

/** Whether `technology` test file `filePath` is genuinely covered by a command, `notRun`, refused preset, or `withoutTests`. */
function isFileCovered(
  filePath: string,
  technology: string,
  observed: readonly ObservedPreset[],
  notRun: readonly AccountNotRun[],
  refusedPresets: readonly RefusedPreset[],
  ctx: CoverageContext,
): boolean {
  const folder = posix.dirname(filePath);
  if (notRun.some((entry) => notRunCoversFile(entry, filePath, technology, ctx))) {
    return true;
  }
  if (
    refusedPresets.some((refused) => refusedPresetCoversFile(refused, filePath, technology, ctx))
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
        const owner = nearestMarkerFolder(folder, ctx.goModDirs);
        if (owner === null || owner === goDir) return true;
        continue;
      }
      if (technology === 'JavaScript') {
        if (jsCommandCoversFile(command, filePath, ctx)) return true;
        continue;
      }
      if (technology === 'PHP') {
        if (phpCommandCoversFile(command, filePath, ctx)) return true;
        continue;
      }
      const cwd = command.cwd ?? '.';
      if (!isWithin(folder, cwd)) continue;
      if (technology === 'Java or Kotlin') {
        if (javaCommandCoversFolder(command, folder, ctx.pomDirs)) return true;
      } else if (technology === 'Python') {
        if (ctx.pythonCovers(cwd, filePath)) return true;
      } else if (technology === 'Rust') {
        const owner = nearestMarkerFolder(folder, ctx.cargoDirs);
        if (owner === null || owner === cwd) return true;
        const ws = ctx.rustWorkspace(cwd);
        const relOwner = cwd === '.' ? owner : owner.slice(cwd.length + 1);
        if (ws !== null && rustWorkspaceIncludes(relOwner, ws)) return true;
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

function fileTechnology(
  path: string,
  read: (path: string) => string | null,
  allowUnknownExtension: boolean,
): string | null {
  const explicit = explicitTestTechnology(path, read);
  if (explicit !== null) return explicit;
  const base = posix.basename(path);
  if (base.startsWith('.') || NON_CODE_FILE.test(base) || NON_TEST_BASENAME.test(base)) {
    return null;
  }
  if (JS_EXT.test(base) && hasJsTestDeclaration(path, read)) return 'JavaScript';
  if (HELPER_BASENAME.test(base)) return null;
  const ext = posix.extname(base).toLowerCase();
  if (ext.length > 0) {
    if (NON_TEST_EXT.has(ext)) return null;
    if (ext === '.php' && isPhpTraitOnly(path, read)) return null;
    if (JS_EXT.test(base) && isJsHelperOnly(path, read)) return null;
    return EXTENSION_TECHNOLOGY[ext] ?? (allowUnknownExtension ? 'Other' : null);
  }
  return shebangTechnology(path, read);
}

/** Include ordinary test files such as tests/cart.js in the workspace count. */
export function isJsTestInFolder(path: string, read: RepositoryTestAccountInput['read']) {
  return (
    JS_EXT.test(path) &&
    outermostTestFolder(path) !== null &&
    fileTechnology(path, read, false) === 'JavaScript'
  );
}

export function coverageContext(
  paths: readonly string[],
  read: RepositoryTestAccountInput['read'],
): CoverageContext {
  const pathSet = new Set(paths);
  const pkgJsonDirs = markerFolders(paths, 'package.json');
  const pythonFilters = new Map<string, (file: string) => boolean>();
  const rustWorkspaceCache = new Map<string, RustWorkspaceInfo | null>();
  const jsWorkspaceCache = new Map<string, JsWorkspaceInfo>();
  const phpUnitCache = new Map<string, PhpUnitConfigInfo | null>();
  return {
    paths,
    pathSet,
    read,
    goModDirs: markerFolders(paths, 'go.mod'),
    pomDirs: markerFolders(paths, 'pom.xml'),
    cargoDirs: markerFolders(paths, 'Cargo.toml'),
    pkgJsonDirs,
    composerDirs: markerFolders(paths, 'composer.json'),
    jsWorkspaces: (dir) => {
      if (!jsWorkspaceCache.has(dir)) {
        jsWorkspaceCache.set(dir, readJsWorkspaces(dir, pkgJsonDirs, read));
      }
      return jsWorkspaceCache.get(dir)!;
    },
    phpUnitConfig: (configPath) => {
      if (!phpUnitCache.has(configPath)) {
        phpUnitCache.set(configPath, parsePhpUnitConfig(configPath, read));
      }
      return phpUnitCache.get(configPath) ?? null;
    },
    pythonCovers: (cwd, file) => {
      if (!pythonFilters.has(cwd)) {
        pythonFilters.set(cwd, pytestPathFilter(pathSet, read, cwd));
      }
      return pythonFilters.get(cwd)!(file);
    },
    rustWorkspace: (cwd) => {
      if (!rustWorkspaceCache.has(cwd)) {
        rustWorkspaceCache.set(cwd, readRustWorkspace(cwd, read));
      }
      return rustWorkspaceCache.get(cwd) ?? null;
    },
  };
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
  refusedPresets = [],
  standaloneOnly = false,
}: RepositoryTestAccountInput): readonly AccountNotRun[] {
  const added: AccountNotRun[] = [];
  const claimedFiles = new Set<string>();
  const emittedKeys = new Set<string>();

  const emit = (entry: AccountNotRun, claimPath?: string, customKey?: string) => {
    const key = customKey ?? `${entry.technology}\0${entry.folder}`;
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
    {
      technology: 'Gherkin',
      match: (path) => /\.feature$/u.test(path),
      reason: 'has Gherkin feature tests (Temrax has no preset for Gherkin yet)',
      toolPattern: /\b(?:cucumber|behave|behat|godog|gherkin)\b/iu,
      extraCheck: (path) => isGherkinFeature(path, read),
    },
  ];

  for (const suite of suffixSuites) {
    for (const path of paths) {
      if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !suite.match(path)) continue;
      if (suite.extraCheck && !suite.extraCheck(path)) {
        claimedFiles.add(path);
        continue;
      }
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !/_test\.exs$/u.test(path)) continue;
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !CYPRESS_CONFIG.test(path)) continue;
    const dir = posix.dirname(path);
    const hasSpec = paths.some(
      (candidate) =>
        candidate !== path &&
        !SUITE_IGNORED.test(candidate) &&
        !isTestDataPath(candidate) &&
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path)) continue;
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
  const playwrightConfigs: {
    readonly dir: string;
    readonly testDirs: readonly string[] | null;
    readonly claimSpecs: boolean;
  }[] = [];
  for (const path of paths) {
    if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !PLAYWRIGHT_CONFIG.test(path)) continue;
    if (!hasPlaywrightSpecBelow(paths, path)) continue;
    const dir = posix.dirname(path);
    const runByCommand = commandCoversTool(observed, dir, isPlaywrightCommand);
    const namedNotRun = notRunMentions(notRun, dir, 'Playwright', /\bplaywright\b/iu);
    playwrightConfigs.push({
      dir,
      testDirs: readPlaywrightTestDirs(path, read),
      claimSpecs: !runByCommand,
    });
    claimedFiles.add(path);
    if (!runByCommand && !namedNotRun) {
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !JS_TEST_NAME.test(path)) continue;
    const dir = posix.dirname(path);
    if (
      playwrightConfigs.some(
        (cfg) =>
          cfg.claimSpecs &&
          (cfg.testDirs !== null
            ? cfg.testDirs.some((td) => isWithin(dir, td))
            : isWithin(dir, cfg.dir)),
      )
    ) {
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
    if (SUITE_IGNORED.test(path) || isTestDataPath(path) || !JS_SCRIPT_EXT.test(path)) continue;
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

  // 1f. XcodeGen (`project.yml` with `bundle.unit-test` / `bundle.ui-testing` targets).
  for (const suite of findXcodeGenSuites(paths, read, SUITE_IGNORED, isTestDataPath)) {
    const dir = suite.entry.folder;
    const covered =
      commandCoversTool(observed, dir, (command) => command.tool === 'xcodebuild') ||
      notRunMentions(notRun, dir, 'Swift', /\bxcode/iu);
    if (!covered) emit(suite.entry, suite.entry.file);
    for (const srcFolder of suite.sourceFolders) {
      for (const candidate of paths) {
        if (candidate.endsWith('.swift') && isWithin(posix.dirname(candidate), srcFolder)) {
          claimedFiles.add(candidate);
        }
      }
    }
  }

  if (standaloneOnly) return added;

  // --- Tier 2: Test folders (`test(s)`, `spec(s)`, `e2e`, `integration`, `it`, `acceptance`,
  //     `features`) and unmistakable test files anywhere outside ignored places ---
  const ctx = coverageContext(paths, read);

  // 1g. PHPUnit `<groups><exclude>` and `defaultTestSuite` filters on planned PHP commands.
  for (const groupEntry of findExcludedPhpUnitGroups(observed, ctx)) {
    emit(groupEntry, undefined, `PHP\0${groupEntry.file}\0${groupEntry.reason}`);
  }

  // 1h. Nested `package.json` with a real test script inside `tests?/` (skipped by `passedOver`).
  for (const nested of findNestedTestFolderPackages(paths, read, (path, tech) =>
    isFileCovered(path, tech, observed, [...notRun, ...added], refusedPresets, ctx),
  )) {
    emit(nested.entry, nested.entry.file);
    for (const candidate of paths) {
      if (isWithin(posix.dirname(candidate), nested.dir) && JS_EXT.test(candidate)) {
        claimedFiles.add(candidate);
      }
    }
  }

  // 1i. Zig inline unit tests under a tracked `build.zig` project.
  const zigFolders = [
    ...new Set(
      paths
        .filter((path) => !SUITE_IGNORED.test(path) && posix.basename(path) === 'build.zig')
        .map((path) => posix.dirname(path)),
    ),
  ].sort();
  for (const zigFolder of zigFolders) {
    const zigSample = paths.find(
      (path) =>
        !SUITE_IGNORED.test(path) &&
        path.endsWith('.zig') &&
        isWithin(posix.dirname(path), zigFolder) &&
        ZIG_TEST_DECL.test(read(path) ?? ''),
    );
    if (!zigSample) continue;
    if (isFileCovered(zigSample, 'Zig', observed, [...notRun, ...added], refusedPresets, ctx)) {
      continue;
    }
    emit(
      {
        technology: 'Zig',
        folder: zigFolder,
        file: zigSample,
        reason: 'has Zig tests that Temrax does not run automatically',
      },
      zigSample,
    );
    for (const candidate of paths) {
      if (candidate.endsWith('.zig') && isWithin(posix.dirname(candidate), zigFolder)) {
        claimedFiles.add(candidate);
      }
    }
  }

  // 1j. Workspace-declared `examples/*` JS/TS packages with a real test script and tracked test
  //     files (skipped by `workspaceFolders` by default).
  const seenExampleWorkspaces = new Set<string>();
  for (const obs of observed) {
    if (obs.technology !== 'JavaScript' || obs.commands.length === 0) continue;
    const ws = ctx.jsWorkspaces(obs.folder);
    for (const memberDir of [...ws.members].sort()) {
      if (seenExampleWorkspaces.has(memberDir)) continue;
      const relMember = obs.folder === '.' ? memberDir : memberDir.slice(obs.folder.length + 1);
      if (!/^examples?(?:\/|$)/u.test(relMember)) continue;
      seenExampleWorkspaces.add(memberDir);
      const pkgPath = `${memberDir}/package.json`;
      const pkgText = read(pkgPath);
      if (pkgText === null) continue;
      let testScript: unknown;
      try {
        const parsed = JSON.parse(pkgText) as { scripts?: Record<string, unknown> };
        testScript = parsed?.scripts?.['test'];
      } catch {
        continue;
      }
      if (
        typeof testScript !== 'string' ||
        testScript.trim().length === 0 ||
        /no test specified/iu.test(testScript)
      ) {
        continue;
      }
      const sampleTest = paths.find(
        (candidate) =>
          isWithin(posix.dirname(candidate), memberDir) &&
          !/(?:^|\/)(?:node_modules|dist|build|out|\.next|\.nuxt)\//u.test(candidate) &&
          JS_TEST_NAME.test(candidate),
      );
      if (!sampleTest) continue;
      if (
        isFileCovered(
          sampleTest,
          'JavaScript',
          observed,
          [...notRun, ...added],
          refusedPresets,
          ctx,
        )
      ) {
        continue;
      }
      emit(
        {
          technology: 'JavaScript',
          folder: memberDir,
          file: pkgPath,
          reason: 'is a workspace package under examples/ with tests that Temrax skips by default',
        },
        pkgPath,
      );
    }
  }

  const GITHUB_EXCLUDED_SUBDIR = /^\.github\/(?:workflows|ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE)\//u;
  const GITHUB_INNER_IGNORED =
    /(?:^|\/)(?:node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|docs|templates|__snapshots__|__fixtures__|__mocks__|bin|obj|target|build|dist|out)\//iu;

  const byOuterFolder = new Map<string, string[]>();
  const outsideExplicit: { readonly path: string; readonly technology: string }[] = [];
  for (const path of paths) {
    if (isTestDataPath(path)) continue;
    if (GENERIC_IGNORED.test(path)) {
      if (
        path.startsWith('.github/') &&
        !GITHUB_EXCLUDED_SUBDIR.test(path) &&
        !GITHUB_INNER_IGNORED.test(path.slice('.github/'.length)) &&
        !claimedFiles.has(path)
      ) {
        const base = posix.basename(path);
        if (!OUTSIDE_HELPER_STEM.test(base) && !OUTSIDE_DATA_TEST_NAME.test(base)) {
          const explicitTech = explicitTestTechnology(path, read);
          if (
            explicitTech !== null &&
            explicitTech !== 'Shell' &&
            explicitTech !== 'PowerShell' &&
            explicitTech !== 'Other'
          ) {
            outsideExplicit.push({ path, technology: explicitTech });
          }
        }
      }
      continue;
    }
    const folder = outermostTestFolder(path);
    if (folder !== null) {
      const list = byOuterFolder.get(folder) ?? [];
      list.push(path);
      byOuterFolder.set(folder, list);
      continue;
    }
    if (claimedFiles.has(path)) continue;
    const base = posix.basename(path);
    if (OUTSIDE_HELPER_STEM.test(base) || OUTSIDE_DATA_TEST_NAME.test(base)) continue;
    const explicitTech = explicitTestTechnology(path, read);
    if (explicitTech !== null) {
      if (explicitTech === 'Shell' && !isStandaloneShellTestScript(path, read)) {
        continue;
      }
      if (explicitTech === 'PowerShell' && /(?:^|\/)\.[^/]+\//u.test(path)) {
        continue;
      }
      if (explicitTech === 'PHP' && /(?:^|\/)src\//u.test(path)) continue;
      outsideExplicit.push({ path, technology: explicitTech });
    }
  }

  for (const [outerFolder, folderPaths] of [...byOuterFolder.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const remaining = folderPaths.filter((path) => !claimedFiles.has(path));
    if (remaining.length === 0) continue;

    // Unknown file endings (`Other`) count only inside `test`, `tests`, and `e2e`; folders named
    // `spec(s)`, `features`, `it`, `integration`, or `acceptance` require a known language or an
    // unmistakable test name so specification/flag files (`spec/openapi.yaml`, `features/flags.yaml`)
    // stay silent.
    const allowUnknownExtension = ANY_ENDING_TEST_FOLDER.test(posix.basename(outerFolder));
    const candidates: {
      readonly path: string;
      readonly technology: string;
      readonly explicit: boolean;
    }[] = [];
    for (const path of remaining) {
      const explicitTech = explicitTestTechnology(path, read);
      const testDirExplicit =
        explicitTech ??
        (SHELL_INTEGRATION_TEST.test(path)
          ? 'Shell'
          : JS_CHECK_TEST_NAME.test(posix.basename(path))
            ? 'JavaScript'
            : null);
      const tech = testDirExplicit ?? fileTechnology(path, read, allowUnknownExtension);
      if (tech === null) continue;
      candidates.push({ path, technology: tech, explicit: testDirExplicit !== null });
    }
    if (candidates.length === 0) continue;

    const currentNotRun = [...notRun, ...added];
    const coveredTechs = new Set<string>();
    for (const { path, technology } of candidates) {
      if (
        !coveredTechs.has(technology) &&
        isFileCovered(path, technology, observed, currentNotRun, refusedPresets, ctx)
      ) {
        coveredTechs.add(technology);
      }
    }

    if (coveredTechs.size === 0) {
      // A test in one language cannot stand in for another suite in the same folder.
      const suites = Map.groupBy(candidates, (item) => item.technology);
      for (const [technology, files] of suites) {
        if (technology === 'Other' && suites.size > 1) continue;
        const sample = files.find((item) => item.explicit) ?? files[0]!;
        emit({
          technology,
          folder: outerFolder,
          file: sample.path,
          reason: `is in "${outerFolder}" and no configured command runs it`,
        });
      }
      continue;
    }

    // The folder itself is covered by at least one command (e.g. `tests/` in cJSON, `test/` in
    // SiftGate, or `tests/cv-visual` in career-ops). Report every unmistakable test file outside
    // vendored subtrees that no configured command actually runs, collapsing nested subdirs under
    // an already-reported uncovered ancestor folder of the same technology.
    const vendored = vendoredSubfoldersIn(outerFolder, folderPaths);
    const uncoveredByDir = new Map<
      string,
      { readonly path: string; readonly technology: string }
    >();
    for (const item of candidates) {
      if (!item.explicit) continue;
      const dir = posix.dirname(item.path);
      if (vendored.some((vendorDir) => isWithin(dir, vendorDir))) continue;
      if (isFileCovered(item.path, item.technology, observed, currentNotRun, refusedPresets, ctx)) {
        continue;
      }
      const key = `${item.technology}\0${dir}`;
      if (!uncoveredByDir.has(key)) uncoveredByDir.set(key, item);
    }
    const emittedDirsByTech = new Map<string, string[]>();
    for (const [key, item] of [...uncoveredByDir.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      const dir = key.slice(key.indexOf('\0') + 1);
      const prior = emittedDirsByTech.get(item.technology) ?? [];
      if (prior.some((ancestor) => isWithin(dir, ancestor))) continue;
      prior.push(dir);
      emittedDirsByTech.set(item.technology, prior);
      emit({
        technology: item.technology,
        folder: dir,
        file: item.path,
        reason: `is in "${dir}" and no configured command runs it`,
      });
    }
  }

  // 2b. Unmistakable test files located outside named test folders (e.g. `scripts/test_release.py`,
  //     `tools/gen.test.ts`, `cs/Foo.Tests/FooTests.cs`, `.github/scripts/*.test.mjs`).
  const currentNotRun = [...notRun, ...added];
  for (const { path, technology } of outsideExplicit) {
    const dir = posix.dirname(path);
    if (isFileCovered(path, technology, observed, currentNotRun, refusedPresets, ctx)) continue;
    emit({
      technology,
      folder: dir,
      file: path,
      reason:
        dir === '.'
          ? 'is in the repository root and no configured command runs it'
          : `is in "${dir}" and no configured command runs it`,
    });
  }

  return added;
}
