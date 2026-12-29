// Second-language JavaScript setup notes beside Go, Rust, .NET, Python and Java,
// and documentation/site/diagram folder separation (`V1.327`, following `V1.320` `go-python.ts`).
// Reads tracked files only and never starts processes or turns a refusal into a guess.
import { posix } from 'node:path';
import { MAXIMUM_COMMANDS } from '../commands/limits.ts';
import type { PresetCommand } from './types.ts';

const DOC_FOLDER_SEGMENT =
  /^(?:docs?|documentation|website|site|antora|diagrams|[\w.-]+-docs|docs-[\w.-]+)$/iu;

const PURE_DOC_GENERATORS: ReadonlySet<string> = new Set([
  '@antora/cli',
  '@antora/site-generator',
  'antora',
  '@docusaurus/core',
  'docusaurus',
  'vitepress',
  'vuepress',
  '@vuepress/core',
  '@astrojs/starlight',
  'nextra',
  'rspress',
  'fumadocs-core',
  'fumadocs-ui',
  'docsify-cli',
  'gitbook-cli',
  '@mermaid-js/mermaid-cli',
  'mermaid-cli',
  '@redocly/cli',
  'redoc-cli',
  'mintlify',
]);

const APP_FRAMEWORKS: ReadonlySet<string> = new Set([
  'express',
  'fastify',
  'koa',
  '@nestjs/core',
  'electron',
  'hono',
]);

const IGNORED_JS_CANDIDATE =
  /(?:^|\/)(?:\.git|\.github|\.local|\.?venv|node_modules|vendor|_vendored|deps|third_party|testdata|fixtures|examples?|samples?|_?templates?|docs?|documentation|website|site|antora|diagrams|[\w.-]+-docs|docs-[\w.-]+|bin|obj|target|build|dist)\//iu;

const HELPER_BASENAME =
  /^(?:conftest|__init__|test_helper|spec_helper|setup|teardown|helper|helpers|common|util|utils|bootstrap|mod|lib|types|constants|config|fixtures?|mocks?|fakes?|stubs?|data|index)\.[^/]+$|\.config\.[cm]?[jt]s$/iu;

const OUTSIDE_HELPER_STEM = /^test_(?:utils?|helpers?|support|data|settings|config|base)\.[^/]+$/iu;

const JS_NAMED_TEST = /^(?:[^/]+\.(?:test|spec)(?:-d)?|[^/]+_test)\.[cm]?[jt]sx?$/iu;

const JS_PREFIX_TEST = /^test_[^/]+\.[cm]?[jt]sx?$/iu;

const JS_CHECK_TEST = /_check\.[cm]?[jt]s$/u;

const TEST_FOLDER_SEGMENT =
  /^(?:tests?|specs?|e2e|integration|it|acceptance|features|__tests__)$/iu;

const LOCALE_PARENT = /^(?:i18n|l10n|locales?|langs?|languages?|translations?|messages?)$/iu;

const TEST_DATA_SEGMENT =
  /^(?:resources|data|assets|golden|snapshots|__snapshots__|__fixtures__|__mocks__)$/iu;

const PLAIN_JS_PATH = /^(?:[\w.-]+\/)*[\w.-]+\.(?:m|c)?js$/u;

const TEST_FOLDER_PACKAGE = /(?:^|\/)(?:tests?|__tests__)\/(?:.*\/)?package\.json$/u;

const COMPETING_FILES =
  /^(?:bun\.lockb?|deno\.jsonc?|vitest\.config\.[cm]?[jt]s|jest\.config\.[cm]?[jt]s|jest\.config\.json|playwright\.config\.[cm]?[jt]s|karma\.conf\.[cm]?[jt]s|\.mocharc(?:\.(?:js|cjs|mjs|json|ya?ml))?|cypress\.config\.[cm]?[jt]s|ava\.config\.[cm]?[jt]s)$/iu;

const COMPETING_DEPS: ReadonlySet<string> = new Set([
  'vitest',
  'jest',
  'mocha',
  'playwright',
  '@playwright/test',
  'karma',
  'ava',
  'tap',
  'cypress',
  'jasmine',
  'tsx',
  'ts-node',
  'typescript',
  'esbuild',
  '@swc/core',
]);

const RUNTIME_HAZARD =
  /\b(?:process\.cwd|fetch|https?\.request|net\.connect|createConnection)\b|https?:\/\/(?:localhost|127\.0\.0\.1)\b/u;

const PLACEHOLDER_SCRIPT = /^echo\s+["']?Error:\s*no test specified["']?\s*&&\s*exit\s+1$/iu;

const SAFE_FOLDER = /^(?:[\w.-]+\/)*[\w.-]+$/u;

type PrimaryFamily = 'Go' | 'Rust' | '.NET' | 'Python' | 'Java';

function parseManifest(text: string | null): Readonly<Record<string, unknown>> | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Readonly<Record<string, unknown>>)
      : null;
  } catch {
    return null;
  }
}

function dependencyNames(manifest: Readonly<Record<string, unknown>> | null): ReadonlySet<string> {
  const names = new Set<string>();
  if (manifest === null) return names;
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const value = manifest[field];
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const key of Object.keys(value as Record<string, unknown>)) names.add(key);
    }
  }
  return names;
}

function testScriptOf(manifest: Readonly<Record<string, unknown>> | null): string | null {
  if (manifest === null) return null;
  const scripts = manifest['scripts'];
  if (scripts === null || typeof scripts !== 'object' || Array.isArray(scripts)) return null;
  const raw = (scripts as Record<string, unknown>)['test'];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || PLACEHOLDER_SCRIPT.test(trimmed)) return null;
  return trimmed;
}

/**
 * Whether a non-root JavaScript folder already proven to contain zero test files and zero test
 * scripts is a documentation, website, or diagram generator folder that should not clutter
 * `notCovered` beside another technology.
 */
export function isDocumentationJsFolder(folder: string, manifestText: string | null): boolean {
  if (folder === '.') return false;
  const deps = dependencyNames(parseManifest(manifestText));
  for (const dep of deps) {
    if (APP_FRAMEWORKS.has(dep)) return false;
  }
  if (folder.split('/').some((segment) => DOC_FOLDER_SEGMENT.test(segment))) return true;
  for (const dep of deps) {
    if (PURE_DOC_GENERATORS.has(dep)) return true;
  }
  return false;
}

function isJsCommand(command: PresetCommand): boolean {
  if (command.format === 'jest-json') return true;
  return /^(?:node|npm|pnpm|yarn|bun|npx|deno)$/u.test(command.tool);
}

function primaryFamilyOf(command: PresetCommand): PrimaryFamily | null {
  const args = command.args ?? [];
  if (command.tool === 'go') {
    return args[args[0] === '-C' ? 2 : 0] === 'test' ? 'Go' : null;
  }
  if (command.tool === 'cargo') {
    return args[0] === 'test' || args[0] === 'nextest' ? 'Rust' : null;
  }
  if (command.tool === 'dotnet') {
    return args[0] === 'test' ? '.NET' : null;
  }
  if (
    command.tool === 'pytest' ||
    ((command.tool === 'python' || command.tool === 'python3') &&
      args.some((arg) => arg === 'pytest' || arg.endsWith('unittest.py'))) ||
    ((command.tool === 'uv' || command.tool === 'poetry') &&
      args.some((arg) => arg === 'pytest' || arg === 'unittest' || arg.endsWith('unittest.py')))
  ) {
    return 'Python';
  }
  if (
    command.tool === 'mvn' ||
    command.tool === 'gradle' ||
    /(?:^|\/)(?:mvnw|gradlew)(?:\.(?:cmd|bat))?$/iu.test(command.tool)
  ) {
    return 'Java';
  }
  return null;
}

function enclosingFolders(file: string): readonly string[] {
  const folders: string[] = [];
  let dir = posix.dirname(file);
  while (true) {
    folders.push(dir);
    if (dir === '.' || dir === '') break;
    const parent = posix.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return folders;
}

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/(^|[^:\\])\/\/[^\r\n]*/gu, '$1');
}

function isModuleFile(
  file: string,
  pathSet: ReadonlySet<string>,
  read: (path: string) => string | null,
): boolean | null {
  if (file.endsWith('.mjs')) return true;
  if (file.endsWith('.cjs')) return false;
  if (!file.endsWith('.js')) return null;
  for (const folder of enclosingFolders(file)) {
    const manifestPath = folder === '.' ? 'package.json' : `${folder}/package.json`;
    if (!pathSet.has(manifestPath)) continue;
    const manifest = parseManifest(read(manifestPath));
    if (manifest === null) return null;
    if (typeof manifest['type'] === 'string') return manifest['type'] === 'module';
    return false;
  }
  return false;
}

function resolveTrackedJs(
  fromFile: string,
  specifier: string,
  kind: 'esm' | 'cjs',
  pathSet: ReadonlySet<string>,
): string | null {
  const base = posix.normalize(posix.join(posix.dirname(fromFile), specifier));
  if (base.startsWith('..')) return null;
  if (kind === 'esm') {
    // Node ESM requires an explicit JS extension; never resolve extensionless or non-JS files.
    return /\.(?:m|c)?js$/u.test(base) && pathSet.has(base) ? base : null;
  }
  if (/\.(?:c)?js$/u.test(base)) return pathSet.has(base) ? base : null;
  if (/\.[^/]+$/u.test(base)) return null;
  return pathSet.has(`${base}.js`) ? `${base}.js` : null;
}

interface ParsedSpecifier {
  readonly specifier: string;
  readonly kind: 'esm' | 'cjs';
}

/**
 * Conservatively extracts every import/export-from/require specifier. Returns `null` (fail-closed)
 * if any `import`, `export ... from`, or `require(` cannot be proven to be a plain literal specifier.
 */
function extractStaticSpecifiers(code: string): readonly ParsedSpecifier[] | null {
  const result: ParsedSpecifier[] = [];

  for (const match of code.matchAll(/(?:^|[^\w$.])import\b/gu)) {
    const start = match.index! + (match[0].length - 'import'.length);
    const tail = code.slice(start);
    if (/^import\s*\.\s*meta\b/u.test(tail)) continue;
    const dyn = /^import\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/u.exec(tail);
    if (dyn) {
      result.push({ specifier: dyn[1]!, kind: 'esm' });
      continue;
    }
    const bare = /^import\s*['"]([^'"\r\n]+)['"]/u.exec(tail);
    if (bare) {
      result.push({ specifier: bare[1]!, kind: 'esm' });
      continue;
    }
    const clause =
      /^import\s*(?:type\s+)?(?:[\w$*]+(?:\s*,\s*(?:\{[^;{}]*\}|\*\s*as\s+[\w$]+))?|\{[^;{}]*\}|\*\s*as\s+[\w$]+)\s*from\s*['"]([^'"\r\n]+)['"]/u.exec(
        tail,
      );
    if (clause) {
      result.push({ specifier: clause[1]!, kind: 'esm' });
      continue;
    }
    return null;
  }

  for (const match of code.matchAll(/(?:^|[^\w$.])export\b/gu)) {
    const start = match.index! + (match[0].length - 'export'.length);
    const tail = code.slice(start);
    if (/^export\s+(?:default\b|async\b|function\b|class\b|const\b|let\b|var\b)/u.test(tail))
      continue;
    const reExport =
      /^export\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^;{}]*\})\s*from\s*['"]([^'"\r\n]+)['"]/u.exec(tail);
    if (reExport) {
      result.push({ specifier: reExport[1]!, kind: 'esm' });
      continue;
    }
    if (/^export\s*\{[^;{}]*\}\s*(?:;|$|\r|\n)/u.test(tail)) continue;
    return null;
  }

  for (const match of code.matchAll(/(?:^|[^\w$.])require\s*\(/gu)) {
    const start = match.index! + match[0].indexOf('require');
    const tail = code.slice(start);
    const req = /^require\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/u.exec(tail);
    if (!req) return null;
    result.push({ specifier: req[1]!, kind: 'cjs' });
  }

  return result;
}

/**
 * Checks that every import/require in `entry` and its tracked relative JS imports uses only `node:*`
 * built-ins or valid tracked relative JS files (never reading non-JS targets or guessing unproved forms).
 */
function importsOnlyNodeBuiltinsAndTrackedFiles(
  entry: string,
  pathSet: ReadonlySet<string>,
  read: (path: string) => string | null,
): boolean {
  const visited = new Set<string>();
  const stack: string[] = [entry];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    if (visited.size >= 16) return false;
    visited.add(current);
    const currentIsEsm = isModuleFile(current, pathSet, read);
    if (currentIsEsm === null) return false;
    const raw = read(current);
    if (raw === null) return false;
    const code = stripJsComments(raw);
    if (RUNTIME_HAZARD.test(code)) return false;

    const parsed = extractStaticSpecifiers(code);
    if (parsed === null) return false;

    for (const { specifier, kind } of parsed) {
      if (specifier.startsWith('node:')) continue;
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        const target = resolveTrackedJs(current, specifier, kind, pathSet);
        if (target === null) return false;
        const targetIsEsm = isModuleFile(target, pathSet, read);
        if (targetIsEsm === null) return false;
        if (kind === 'esm' ? !targetIsEsm : targetIsEsm) return false;
        stack.push(target);
        continue;
      }
      return false;
    }
  }
  return true;
}

function plainNodeTest(
  file: string,
  paths: readonly string[],
  read: (path: string) => string | null,
): boolean {
  if (!PLAIN_JS_PATH.test(file)) return false;
  const pathSet = new Set(paths);
  const folders = enclosingFolders(file);
  const folderSet = new Set(folders);

  for (const path of paths) {
    if (!folderSet.has(posix.dirname(path))) continue;
    if (COMPETING_FILES.test(posix.basename(path))) return false;
  }

  for (const folder of folders) {
    const manifestPath = folder === '.' ? 'package.json' : `${folder}/package.json`;
    if (!pathSet.has(manifestPath)) continue;
    const manifest = parseManifest(read(manifestPath));
    if (manifest === null) return false;
    if (testScriptOf(manifest) !== null) return false;
    const deps = dependencyNames(manifest);
    for (const dep of deps) {
      if (COMPETING_DEPS.has(dep)) return false;
    }
  }

  const fileIsEsm = isModuleFile(file, pathSet, read);
  if (fileIsEsm === null) return false;
  const raw = read(file);
  if (raw === null) return false;
  const code = stripJsComments(raw);
  const parsed = extractStaticSpecifiers(code);
  if (parsed === null) return false;
  const hasNodeTest = parsed.some(
    ({ specifier, kind }) => specifier === 'node:test' && kind === (fileIsEsm ? 'esm' : 'cjs'),
  );
  if (!hasNodeTest) return false;

  return importsOnlyNodeBuiltinsAndTrackedFiles(file, pathSet, read);
}

function isInsideTestFolder(path: string): boolean {
  const parts = path.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const segment = parts[i]!;
    if (!TEST_FOLDER_SEGMENT.test(segment)) continue;
    const lower = segment.toLowerCase();
    if (lower === 'it' && i > 0 && LOCALE_PARENT.test(parts[i - 1]!)) continue;
    const srcIndex = parts.lastIndexOf('src', i - 1);
    if (srcIndex >= 0 && (srcIndex < i - 1 || lower === 'features')) return false;
    const innerDirs = parts.slice(i + 1, -1);
    return !innerDirs.some((part) => TEST_DATA_SEGMENT.test(part));
  }
  return false;
}

function isJsTestCandidate(path: string): boolean {
  if (IGNORED_JS_CANDIDATE.test(path)) return false;
  const base = posix.basename(path);
  if (JS_NAMED_TEST.test(base)) return true;
  if (JS_PREFIX_TEST.test(base)) {
    return !HELPER_BASENAME.test(base) && !OUTSIDE_HELPER_STEM.test(base);
  }
  return JS_CHECK_TEST.test(base) && isInsideTestFolder(path);
}

function findJsCandidates(
  paths: readonly string[],
  read: (path: string) => string | null,
): {
  readonly files: readonly string[];
  readonly testFolderPackages: readonly string[];
} {
  const files = paths.filter(isJsTestCandidate).sort((a, b) => a.localeCompare(b));
  const testFolderPackages = paths
    .filter(
      (path) =>
        !IGNORED_JS_CANDIDATE.test(path) &&
        TEST_FOLDER_PACKAGE.test(path) &&
        testScriptOf(parseManifest(read(path))) !== null,
    )
    .sort((a, b) => a.localeCompare(b));
  return { files, testFolderPackages };
}

function sharedSubfolderCwd(
  files: readonly string[],
  testFolderPackages: readonly string[],
  paths: readonly string[],
): string | undefined {
  const pathSet = new Set(paths);
  const folders = new Set<string>();
  for (const pkg of testFolderPackages) folders.add(posix.dirname(pkg));
  for (const file of files) {
    const owner = enclosingFolders(file).find(
      (dir) => dir !== '.' && pathSet.has(`${dir}/package.json`),
    );
    folders.add(owner ?? '.');
  }
  if (folders.size !== 1) return undefined;
  const [only] = folders;
  return only && only !== '.' && SAFE_FOLDER.test(only) ? only : undefined;
}

function buildJsNote(
  paths: readonly string[],
  read: (path: string) => string | null,
  mode:
    | { readonly kind: 'command'; readonly keepLabel: string; readonly atLimit: boolean }
    | { readonly kind: 'python-adapter' },
): string | null {
  const { files, testFolderPackages } = findJsCandidates(paths, read);
  if (files.length === 0 && testFolderPackages.length === 0) return null;

  const first = files[0] ?? testFolderPackages[0]!;
  const extraCount = files.length > 0 ? files.length - 1 : testFolderPackages.length - 1;
  const subject =
    'No separate JavaScript command is configured for ' +
    JSON.stringify(first) +
    (extraCount > 0 ? ` and ${extraCount} more possible test files` : '') +
    '. ';

  if (mode.kind === 'command' && mode.atLimit) {
    return (
      subject + 'Review the JavaScript suite and the existing commands before adding a test runner.'
    );
  }

  const known =
    files.length === 1 && testFolderPackages.length === 0 && plainNodeTest(first, paths, read);
  const report = '{reports}/javascript.xml';
  const cwd = known ? undefined : sharedSubfolderCwd(files, testFolderPackages, paths);
  const extra: PresetCommand = {
    name: 'javascript-tests',
    ...(cwd !== undefined ? { cwd } : {}),
    tool: known ? 'node' : '<program>',
    args: known
      ? ['--test', '--test-reporter=junit', `--test-reporter-destination=${report}`, first]
      : [`<arguments to run the suite and write JUnit XML to ${report}>`],
    format: 'junit-xml',
    reports: [{ files: report }],
  };
  const next = known
    ? 'The file uses Node\u2019s built-in node:test runner without external package imports. First check that it passes in the verification environment.'
    : 'If these are tests, confirm the runner, dependencies and required services. Replace the placeholders in this template before use.';

  if (mode.kind === 'python-adapter') {
    return (
      subject +
      next +
      ' Keep Python tests by switching evidence.stack.adapter to "command" in temrax.config.json on the default branch with your Python pytest command and this entry:\n' +
      JSON.stringify(extra)
    );
  }

  return (
    subject +
    next +
    ` Keep the ${mode.keepLabel} commands and append the entry to evidence.stack.commands in temrax.config.json on the default branch.\n` +
    JSON.stringify(extra)
  );
}

/**
 * Interactive setup note for omitted JavaScript tests beside Go, Rust, .NET, Python, or Java
 * commands. Keeps all configured commands untouched and never overrides a refusal with a guess.
 */
export function secondLanguageJsNotes(
  configured: readonly PresetCommand[],
  paths: readonly string[],
  read: (path: string) => string | null,
): readonly string[] {
  if (configured.length === 0 || configured.some(isJsCommand)) return [];
  const families = new Set<PrimaryFamily>();
  for (const command of configured) {
    const family = primaryFamilyOf(command);
    if (family === null) return [];
    families.add(family);
  }
  const keepLabel = families.size === 1 ? [...families][0]! : 'existing';
  const atLimit =
    configured.length >= MAXIMUM_COMMANDS ||
    configured.some(({ name }) => name === 'javascript-tests');
  const note = buildJsNote(paths, read, { kind: 'command', keepLabel, atLimit });
  return note === null ? [] : [note];
}

/**
 * Interactive setup note for omitted JavaScript tests beside the built-in root `python` adapter.
 */
export function secondLanguageJsNoteForPythonAdapter(
  paths: readonly string[],
  read: (path: string) => string | null,
): string | null {
  return buildJsNote(paths, read, { kind: 'python-adapter' });
}
