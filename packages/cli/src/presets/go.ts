import { posix } from 'node:path';
import { shellWord } from '../shell-word.ts';
import { goPythonNote } from './go-python.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Go';
export const markers = ['go.mod', 'go.work'];

const environment = ['GOPATH', 'GOMODCACHE', 'GOCACHE', 'GOPRIVATE', 'XDG_CACHE_HOME', 'APPDATA'];

// TestMain with *testing.M is a harness. With *testing.T it is an ordinary test.
const testMainWithT = /^[ \t]*func\s+TestMain\s*\(\s*(?:\w+\s*)?\*\s*(?:\w+\s*\.\s*)?T\s*,?\s*\)/mu;
const runnableGoTest =
  /^[ \t]*func[ \t]+(?:Test(?!Main\b)(?:[^a-z(\s][^(\s]*)?|Fuzz(?:[^a-z(\s][^(\s]*)?)[ \t]*\(/mu;
const runnableGoExample = /^[ \t]*func[ \t]+Example(?:[^a-z(\s][^(\s]*)?[ \t]*\(/mu;
const goExampleOutput = /^\s*(?:Unordered[ \t]+)?Output:/iu;

const STANDARD_BUILD_TAGS = new Set([
  'aix',
  'android',
  'darwin',
  'dragonfly',
  'freebsd',
  'hurd',
  'illumos',
  'ios',
  'js',
  'linux',
  'netbsd',
  'openbsd',
  'plan9',
  'solaris',
  'unix',
  'wasip1',
  'windows',
  '386',
  'amd64',
  'arm',
  'arm64',
  'loong64',
  'mips',
  'mips64',
  'mips64le',
  'mipsle',
  'ppc64',
  'ppc64le',
  'riscv64',
  's390x',
  'sparc64',
  'wasm',
  'cgo',
  'gc',
  'gccgo',
  'race',
  'msan',
  'asan',
  'boringcrypto',
  'gofuzz',
  'timetzdata',
]);

const isStandardTag = (tag: string) =>
  STANDARD_BUILD_TAGS.has(tag) || /^go1\.\d+$/u.test(tag) || tag.startsWith('goexperiment.');

function stripGoCommentsAndStrings(
  source: string,
  keepQuotedStrings = false,
  comment?: (text: string) => void,
): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      const start = i;
      while (i < source.length && source[i] !== '\n') i += 1;
      comment?.(source.slice(start, i));
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      const start = i;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      comment?.(source.slice(start, i));
      i += 2;
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === quote) i += 1;
      if (keepQuotedStrings && quote === '"') out += source.slice(start, i);
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const hasRunnableGoTest = (source: string) => {
  let hasOutput = false;
  const stripped = stripGoCommentsAndStrings(source, false, (text) => {
    if (goExampleOutput.test(text)) hasOutput = true;
  });
  return (
    runnableGoTest.test(stripped) ||
    testMainWithT.test(stripped) ||
    (hasOutput && runnableGoExample.test(stripped))
  );
};

/** Reads the `//go:build` expression (or legacy `// +build` line) before `package`. */
function buildConstraintOf(source: string): string | null {
  const lines = source.split(/\r\n|\n|\r/u);
  let legacy: string | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^package\s+/u.test(line)) break;
    const modern = /^\/\/go:build\s+(.+)$/u.exec(line);
    if (modern) return modern[1]!.trim();
    const old = /^\/\/\s*\+build\s+(.+)$/u.exec(line);
    if (old && legacy === null) legacy = old[1]!.trim();
  }
  return legacy;
}

/**
 * Custom positive build tags required by a file (such as `//go:build integration` or every branch
 * of `//go:build test_db_postgres || test_db_sqlite`), or `[]` when the file compiles under default
 * `go test` (including OS/arch/go1.x and negated tags like `!frps`).
 */
function requiredCustomTags(
  constraint: string | null,
  activeTags: ReadonlySet<string>,
): readonly string[] {
  if (constraint === null) return [];
  // Normalize legacy space-separated OR and comma-separated AND into `&&` / `||` form.
  const expr =
    constraint.includes('&&') || constraint.includes('||')
      ? constraint
      : constraint
          .split(/\s+/u)
          .filter(Boolean)
          .map((group) => group.split(',').join(' && '))
          .join(' || ');
  // Evaluate each top-level OR branch: if ANY branch can be satisfied without custom tags, default runs.
  const branches = expr.split('||').map((part) => part.trim());
  const needed: string[] = [];
  const seen = new Set<string>();
  for (const branch of branches) {
    const terms = branch
      .replace(/[()]/gu, ' ')
      .split('&&')
      .map((term) => term.trim())
      .filter(Boolean);
    const customInBranch: string[] = [];
    for (const term of terms) {
      if (term.startsWith('!')) continue;
      if (!/^[A-Za-z0-9_.]+$/u.test(term)) continue;
      if (isStandardTag(term) || activeTags.has(term)) continue;
      customInBranch.push(term);
    }
    if (customInBranch.length === 0) return [];
    const tag = customInBranch[0]!;
    if (!seen.has(tag)) {
      seen.add(tag);
      needed.push(tag);
    }
  }
  return needed;
}

/**
 * Returns the active fallback tag that switches `constraint` off (for example `//go:build !noweb`
 * when setup adds `-tags noweb`), or `null` when at least one OR branch still compiles under
 * `activeTags`.
 */
function switchedOffByActiveTag(
  constraint: string | null,
  activeTags: ReadonlySet<string>,
): string | null {
  if (constraint === null || activeTags.size === 0) return null;
  const expr =
    constraint.includes('&&') || constraint.includes('||')
      ? constraint
      : constraint
          .split(/\s+/u)
          .filter(Boolean)
          .map((group) => group.split(',').join(' && '))
          .join(' || ');
  const branches = expr.split('||').map((part) => part.trim());
  let disabledBy: string | null = null;
  for (const branch of branches) {
    const terms = branch
      .replace(/[()]/gu, ' ')
      .split('&&')
      .map((term) => term.trim())
      .filter(Boolean);
    let branchDisabledBy: string | null = null;
    for (const term of terms) {
      if (term.startsWith('!') && activeTags.has(term.slice(1))) {
        branchDisabledBy = term.slice(1);
        break;
      }
    }
    if (branchDisabledBy === null) return null;
    disabledBy ??= branchDisabledBy;
  }
  return disabledBy;
}

const simpleNegatedTag = (constraint: string | null): string | null => {
  if (constraint === null) return null;
  const match = /^!([A-Za-z0-9_]+)$/u.exec(constraint.trim());
  return match && !isStandardTag(match[1]!) ? match[1]! : null;
};

const simplePositiveTag = (constraint: string | null): string | null => {
  if (constraint === null) return null;
  const match = /^([A-Za-z0-9_]+)$/u.exec(constraint.trim());
  return match && !isStandardTag(match[1]!) ? match[1]! : null;
};

function embedPatternsOf(source: string): readonly string[] {
  const patterns: string[] = [];
  for (const match of source.matchAll(/^\/\/go:embed[ \t]+(.+)$/gmu)) {
    const raw = match[1]!.trim();
    const tokens = raw.match(/"[^"]+"|`[^`]+`|\S+/gu) ?? [];
    for (const token of tokens) {
      const unquoted =
        (token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith('`') && token.endsWith('`'))
          ? token.slice(1, -1)
          : token;
      const cleaned = unquoted.replace(/^all:/u, '').replace(/^\.\//u, '').replace(/\/+$/u, '');
      if (cleaned) patterns.push(cleaned);
    }
  }
  return patterns;
}

function globMatches(pattern: string, candidate: string): boolean {
  const escaped = pattern
    .replace(/[\\^$.|+(){}]/gu, '\\$&')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]');
  return new RegExp(`^${escaped}(?:$|/)`, 'u').test(candidate);
}

function embedPatternTracked(
  pkgDir: string,
  pattern: string,
  moduleRelPaths: readonly string[],
): boolean {
  const prefix = pkgDir === '.' ? '' : `${pkgDir}/`;
  const target = prefix + pattern;
  if (!/[*?[\]]/u.test(pattern)) {
    return moduleRelPaths.some((path) => path === target || path.startsWith(`${target}/`));
  }
  return moduleRelPaths.some((path) => globMatches(target, path));
}

interface FallbackTag {
  readonly tag: string;
  readonly pattern: string;
}

/**
 * Finds negated build tags whose `//go:embed` target is untracked while a sibling file in the same
 * package provides the positive-tag stub (for example `//go:build !noweb` + `//go:embed dist`
 * beside `//go:build noweb`).
 */
function fallbackEmbedTags(
  moduleFolder: string,
  moduleFiles: readonly string[],
  read: PresetProject['read'],
): readonly FallbackTag[] {
  const prefix = moduleFolder === '.' ? '' : `${moduleFolder}/`;
  const relPaths = moduleFiles.map((path) => (prefix ? path.slice(prefix.length) : path));
  const goByDir = new Map<string, string[]>();
  for (const rel of relPaths) {
    if (!rel.endsWith('.go') || rel.endsWith('_test.go')) continue;
    const dir = posix.dirname(rel);
    const list = goByDir.get(dir) ?? [];
    list.push(rel);
    goByDir.set(dir, list);
  }
  const tags = new Map<string, string>();
  for (const [dir, files] of goByDir) {
    if (files.length < 2) continue;
    const stubs = new Set<string>();
    const missingNegated: { readonly tag: string; readonly pattern: string }[] = [];
    for (const rel of files) {
      const full = prefix + rel;
      const text = read(full);
      if (text === null) continue;
      const constraint = buildConstraintOf(text);
      const pos = simplePositiveTag(constraint);
      if (pos !== null) {
        stubs.add(pos);
        continue;
      }
      const neg = simpleNegatedTag(constraint);
      if (neg === null) continue;
      const embeds = embedPatternsOf(text);
      const missing = embeds.find((pattern) => !embedPatternTracked(dir, pattern, relPaths));
      if (missing !== undefined) {
        missingNegated.push({ tag: neg, pattern: missing });
      }
    }
    for (const { tag, pattern } of missingNegated) {
      if (stubs.has(tag) && !tags.has(tag)) tags.set(tag, pattern);
    }
  }
  return [...tags.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([tag, pattern]) => ({ tag, pattern }));
}

const MAKEFILE_NAMES = ['Makefile', 'GNUmakefile'] as const;

/**
 * Reads unconditional top-level `GOFLAGS` `-tags` values from a module's Makefile only when a
 * single literal unconditional assignment is exported with no overrides, conditionals, or unexport.
 */
function makefileGoBuildTags(
  moduleFolder: string,
  tracked: ReadonlySet<string>,
  read: PresetProject['read'],
): readonly { readonly tag: string; readonly file: string }[] {
  const perFile: { readonly file: string; readonly tags: readonly string[] }[] = [];
  for (const name of MAKEFILE_NAMES) {
    const file = posix.join(moduleFolder, name);
    if (!tracked.has(file)) continue;
    const text = read(file);
    if (text === null) continue;
    let condDepth = 0;
    let assignments = 0;
    let exported = false;
    let ambiguous = false;
    let assignedRhs: string | null = null;
    for (const rawLine of text.split(/\r\n|\n|\r/u)) {
      const clean = rawLine.replace(/#.*$/u, '').trim();
      if (!clean) continue;
      if (/^(?:ifeq|ifneq|ifdef|ifndef)\b/u.test(clean)) {
        condDepth += 1;
        if (/\bGOFLAGS\b/u.test(clean)) ambiguous = true;
        continue;
      }
      if (/^endif\b/u.test(clean)) {
        condDepth = Math.max(0, condDepth - 1);
        continue;
      }
      if (/^unexport\b/u.test(clean) && (clean === 'unexport' || /\bGOFLAGS\b/u.test(clean))) {
        ambiguous = true;
        continue;
      }
      if (!rawLine.startsWith('\t') && condDepth === 0) {
        const assign = /^(?:export[ \t]+)?GOFLAGS[ \t]*([:?]?=)[ \t]*(.*)$/u.exec(clean);
        if (assign) {
          assignments += 1;
          if (/^export[ \t]+/u.test(clean)) exported = true;
          const rhs = assign[2]!.trim();
          if (rhs.includes('$') || rhs.includes('`')) ambiguous = true;
          assignedRhs = rhs;
          continue;
        }
        if (/^export[ \t]+(?:[A-Za-z0-9_]+[ \t]+)*GOFLAGS(?:[ \t]+[A-Za-z0-9_]+)*$/u.test(clean)) {
          exported = true;
          continue;
        }
      }
      if (/\bGOFLAGS\b/u.test(clean)) {
        ambiguous = true;
      }
    }
    if (assignments !== 1 || !exported || ambiguous || assignedRhs === null) {
      continue;
    }
    const found = new Set<string>();
    for (const tagMatch of assignedRhs.matchAll(
      /(?:^|[ \t])--?tags(?:=|[ \t]+)(?:"([^"]+)"|'([^']+)'|(\S+))/gu,
    )) {
      const rawValue = tagMatch[1] ?? tagMatch[2] ?? tagMatch[3] ?? '';
      for (const token of rawValue.split(/[, \t]+/u)) {
        if (token && /^[A-Za-z0-9_.]+$/u.test(token) && !isStandardTag(token)) found.add(token);
      }
    }
    if (found.size > 0) {
      perFile.push({ file, tags: [...found].sort((a, b) => a.localeCompare(b)) });
    }
  }
  if (perFile.length === 0) return [];
  if (perFile.length > 1) {
    const firstKey = perFile[0]!.tags.join(',');
    if (perFile.some((entry) => entry.tags.join(',') !== firstKey)) return [];
  }
  const chosen = perFile[0]!;
  return chosen.tags.map((tag) => ({ tag, file: chosen.file }));
}

interface ExcludedSuite {
  readonly tags: readonly string[];
  readonly folder: string;
  readonly file: string;
  readonly moduleFolder: string;
  readonly root: string;
  readonly kind: string;
}

/** Delimit arguments for the command parser, then quote the entire line for the shell. */
function goOption(args: readonly string[]): string | null {
  if ((args[0] === '-C' && args[1]?.startsWith('-')) || args.some((value) => /['{}]/u.test(value)))
    return null;
  const words = args.map((value) => (/[\s&;()]/u.test(value) ? `'${value}'` : value));
  const line = shellWord(`go ${words.join(' ')}`);
  return line === null
    ? null
    : `--test-command ${line} --test-format go-json --test-reports stdout`;
}

// Named commands replace the presets. Wait for every module before printing the options.
function suiteAdvice(suite: ExcludedSuite, defaults: readonly (string | null)[]): string {
  const { moduleFolder, root, kind } = suite;
  const why = `is left out because the folder is named ${kind}`;
  const change = moduleFolder === '.' ? [] : ['-C', moduleFolder];
  const tags = suite.tags.length ? ['-tags', suite.tags.join(',')] : [];
  const extra = goOption([...change, 'test', '-json', ...tags, `./${root}/...`]);
  if (extra === null || defaults.includes(null))
    return `${why}. To include ${JSON.stringify(suite.folder)}, name all project test commands and use go-json reports on stdout for Go.`;
  return `${why}. To include it, keep all other project commands and use these Go options together \`${[extra, ...defaults].join(' ')}\``;
}

const excludedSuiteRootOf = (
  relPath: string,
): { readonly root: string; readonly kind: 'e2e' | 'integration' | 'bench' } | null => {
  const parts = posix.dirname(relPath).split('/');
  for (let i = 0; i < parts.length; i += 1) {
    const lower = parts[i]!.toLowerCase();
    const first = parts[0]!.toLowerCase();
    const underTestDir = i === 1 && (first === 'test' || first === 'tests' || first === 'testing');
    if ((underTestDir && lower.startsWith('e2e')) || /^e2e(?:[_-]|tests?$|$)/u.test(lower)) {
      return { root: parts.slice(0, i + 1).join('/'), kind: 'e2e' };
    }
    if (underTestDir && (lower === 'bench' || lower === 'integration')) {
      return { root: parts.slice(0, i + 1).join('/'), kind: lower };
    }
  }
  return null;
};

const isAncestorOf = (dir: string, target: string) =>
  dir === '.' ? target !== '.' : target.startsWith(`${dir}/`);

const isInsideDir = (dir: string, filePath: string) =>
  dir === '.' ? true : filePath === dir || filePath.startsWith(`${dir}/`);

/** Computes compact `go test` package patterns that cover every unit test while skipping `e2eRoots`. */
function packagePatternsExcluding(
  unitRelFiles: readonly string[],
  e2eRoots: ReadonlySet<string>,
): readonly string[] {
  const patterns: string[] = [];
  const visit = (dir: string) => {
    if (e2eRoots.has(dir)) return;
    const hasUnitHere = unitRelFiles.some((file) => isInsideDir(dir, file));
    if (!hasUnitHere) return;
    const splitsBelow = [...e2eRoots].some((root) => isAncestorOf(dir, root));
    if (!splitsBelow) {
      patterns.push(dir === '.' ? './...' : `./${dir}/...`);
      return;
    }
    if (unitRelFiles.some((file) => posix.dirname(file) === dir)) {
      patterns.push(dir === '.' ? '.' : `./${dir}`);
    }
    const children = new Set<string>();
    const prefix = dir === '.' ? '' : `${dir}/`;
    for (const file of unitRelFiles) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash !== -1) children.add(prefix + rest.slice(0, slash));
    }
    for (const child of [...children].sort()) visit(child);
  };
  visit('.');
  return patterns;
}

interface TagFolders {
  readonly filesByFolder: Map<string, string>;
}

interface SwitchedOffTagFolders extends TagFolders {
  readonly detail: string;
}

interface ModuleSummary {
  readonly folder: string;
  readonly tags: readonly string[];
  readonly patterns: readonly string[];
  readonly tested: boolean;
  readonly withoutTests: boolean;
  readonly notRun: readonly (NotRun | ExcludedSuite)[];
  readonly customTags: ReadonlyMap<string, TagFolders>;
  readonly switchedOffTags: ReadonlyMap<string, SwitchedOffTagFolders>;
}

function recordTagFolder(filesByFolder: Map<string, string>, folder: string, file: string): void {
  const prev = filesByFolder.get(folder);
  if (prev === undefined || file.localeCompare(prev) < 0) filesByFolder.set(folder, file);
}

const isComplementImport = (modPath: string) =>
  modPath === 'github.com/matrix-org/complement' ||
  modPath.startsWith('github.com/matrix-org/complement/');

function complementSuiteFile(
  folder: string,
  testEntries: readonly { readonly file: string; readonly source: string | null }[],
  read: PresetProject['read'],
): string | null {
  if (!requiresGoModule(folder, read, isComplementImport)) return null;
  let firstTest: string | null = null;
  let callsTestMain = false;
  for (const { file, source } of testEntries) {
    if (firstTest === null || file.localeCompare(firstTest) < 0) firstTest = file;
    if (
      !callsTestMain &&
      source !== null &&
      /\bcomplement\.TestMain\s*\(/u.test(stripGoCommentsAndStrings(source))
    ) {
      callsTestMain = true;
    }
  }
  return callsTestMain && firstTest !== null ? firstTest : null;
}

// ./... stops at the next go.mod. Only the nearest module owns a file.
function modulesOf({ paths, read }: PresetProject): readonly ModuleSummary[] {
  const own = paths.filter(
    (path) => !/(?:^|\/)(?:vendor|testdata|node_modules|[._][^/]*)\//u.test(path),
  );
  const tracked = new Set(own);
  const moduleFolders = new Set<string>();
  for (const file of own)
    if (posix.basename(file) === 'go.mod') moduleFolders.add(posix.dirname(file));

  const filesByModule = new Map<string, string[]>();
  for (const folder of moduleFolders) filesByModule.set(folder, []);
  for (const file of own) {
    let folder = posix.dirname(file);
    while (folder !== '.' && !moduleFolders.has(folder)) folder = posix.dirname(folder);
    const list = filesByModule.get(folder);
    if (list) list.push(file);
  }

  const summaries: ModuleSummary[] = [];
  for (const [folder, files] of filesByModule) {
    const prefix = folder === '.' ? '' : `${folder}/`;
    const fallbackTags = fallbackEmbedTags(folder, files, read);
    const makeTags = makefileGoBuildTags(folder, tracked, read);
    const detailByTag = new Map<string, string>();
    for (const entry of fallbackTags)
      detailByTag.set(entry.tag, `because "${entry.pattern}" is not tracked`);
    for (const entry of makeTags) {
      if (!detailByTag.has(entry.tag)) detailByTag.set(entry.tag, `from GOFLAGS in ${entry.file}`);
    }
    const tags = [...detailByTag.keys()].sort((a, b) => a.localeCompare(b));
    const activeTags = new Set(tags);
    const unitRelFiles: string[] = [];
    const excludedSuitesByRoot = new Map<
      string,
      {
        readonly kind: 'e2e' | 'integration' | 'bench';
        readonly files: string[];
        needsTags: boolean;
      }
    >();
    const notRun: (NotRun | ExcludedSuite)[] = [];
    const customTags = new Map<string, TagFolders>();
    const switchedOffTags = new Map<string, SwitchedOffTagFolders>();

    const testEntries: {
      readonly file: string;
      readonly source: string | null;
      readonly runnable: boolean;
    }[] = [];
    for (const file of files) {
      if (!/^[^._].*_test\.go$/u.test(posix.basename(file))) continue;
      const source = read(file);
      testEntries.push({
        file,
        source,
        runnable: source === null || hasRunnableGoTest(source),
      });
    }

    const complementFile = complementSuiteFile(folder, testEntries, read);
    if (complementFile !== null) {
      summaries.push({
        folder,
        tags,
        patterns: ['./...'],
        tested: false,
        withoutTests: false,
        notRun: [
          {
            folder,
            file: complementFile,
            reason: 'is a Complement container integration suite, which needs a built server image',
          },
        ],
        customTags,
        switchedOffTags,
      });
      continue;
    }

    const runnableTestDirs = new Set(
      testEntries.filter((entry) => entry.runnable).map((entry) => posix.dirname(entry.file)),
    );

    for (const { file, source, runnable } of testEntries) {
      const constraint = source === null ? null : buildConstraintOf(source);
      if (!runnable) {
        const testFolder = posix.dirname(file);
        if (source !== null && runnableTestDirs.has(testFolder)) {
          for (const tag of requiredCustomTags(constraint, activeTags)) {
            if (tag === 'ignore') continue;
            const group = customTags.get(tag) ?? { filesByFolder: new Map<string, string>() };
            recordTagFolder(group.filesByFolder, testFolder, file);
            customTags.set(tag, group);
          }
        }
        continue;
      }
      const rel = prefix ? file.slice(prefix.length) : file;
      const disabledBy = switchedOffByActiveTag(constraint, activeTags);
      if (disabledBy !== null) {
        const testFolder = posix.dirname(file);
        const group = switchedOffTags.get(disabledBy) ?? {
          detail: detailByTag.get(disabledBy) ?? 'because "embedded files" is not tracked',
          filesByFolder: new Map<string, string>(),
        };
        recordTagFolder(group.filesByFolder, testFolder, file);
        switchedOffTags.set(disabledBy, group);
        continue;
      }
      const reqTags = requiredCustomTags(constraint, activeTags);
      if (reqTags.length > 0) {
        const testFolder = posix.dirname(file);
        for (const tag of reqTags) {
          const group = customTags.get(tag) ?? { filesByFolder: new Map<string, string>() };
          recordTagFolder(group.filesByFolder, testFolder, file);
          customTags.set(tag, group);
        }
        continue;
      }
      const suite = excludedSuiteRootOf(rel);
      if (suite !== null) {
        const entry = excludedSuitesByRoot.get(suite.root) ?? {
          kind: suite.kind,
          files: [],
          needsTags: false,
        };
        if (tags.length && requiredCustomTags(constraint, new Set()).length > 0)
          entry.needsTags = true;
        entry.files.push(file);
        excludedSuitesByRoot.set(suite.root, entry);
      } else {
        unitRelFiles.push(rel);
      }
    }

    const excludedCount = [...excludedSuitesByRoot.values()].reduce(
      (sum, entry) => sum + entry.files.length,
      0,
    );
    const pushExcludedSuites = () => {
      for (const [suiteRoot, { kind, files: list, needsTags }] of [
        ...excludedSuitesByRoot.entries(),
      ].sort(([a], [b]) => a.localeCompare(b))) {
        notRun.push({
          folder: posix.join(folder, suiteRoot),
          file: list[0]!,
          moduleFolder: folder,
          root: suiteRoot,
          tags: needsTags ? tags : [],
          kind,
        });
      }
    };

    if (unitRelFiles.length > 0 && excludedCount > 0 && unitRelFiles.length >= excludedCount) {
      const excludedRoots = new Set(excludedSuitesByRoot.keys());
      pushExcludedSuites();
      summaries.push({
        folder,
        tags,
        patterns: packagePatternsExcluding(unitRelFiles, excludedRoots),
        tested: true,
        withoutTests: false,
        notRun,
        customTags,
        switchedOffTags,
      });
      continue;
    }

    if (folder !== '.' && unitRelFiles.length === 0 && excludedCount > 0) {
      pushExcludedSuites();
      summaries.push({
        folder,
        tags,
        patterns: ['./...'],
        tested: false,
        withoutTests: false,
        notRun,
        customTags,
        switchedOffTags,
      });
      continue;
    }

    const tested = unitRelFiles.length > 0 || excludedCount > 0;
    summaries.push({
      folder,
      tags,
      patterns: ['./...'],
      tested,
      withoutTests: !tested,
      notRun,
      customTags,
      switchedOffTags,
    });
  }
  return summaries;
}

interface WorkFile {
  readonly file: string;
  readonly modules: ReadonlySet<string>;
}

/** Parses `use` directories from each `go.work` file in the repository, keyed by its folder. */
function workFilesOf({ paths, read }: PresetProject): ReadonlyMap<string, WorkFile> {
  const byDir = new Map<string, WorkFile>();
  for (const file of paths) {
    if (posix.basename(file) !== 'go.work') continue;
    if (/(?:^|\/)(?:vendor|testdata|node_modules|[._][^/]*)\//u.test(file)) continue;
    const text = read(file);
    if (text === null) continue;
    const workDir = posix.dirname(file);
    const used = new Set<string>();
    let hasUse = false;
    const addEntries = (raw: string) => {
      const tokens = raw.match(/"[^"]+"|`[^`]+`|\S+/gu) ?? [];
      for (const token of tokens) {
        hasUse = true;
        let value = token;
        if (
          (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
          (value.startsWith('`') && value.endsWith('`') && value.length >= 2)
        ) {
          value = value.slice(1, -1);
        }
        const joined = posix.join(workDir, value.replaceAll('\\', '/'));
        const normalized = posix.normalize(joined).replace(/\/+$/u, '') || '.';
        if (normalized === '..' || normalized.startsWith('../')) continue;
        used.add(normalized);
      }
    };
    let inUse = false;
    for (const rawLine of text.split(/\r\n|\n|\r/u)) {
      const line = rawLine.replace(/\/\/.*$/u, '').trim();
      if (!line) continue;
      if (inUse) {
        const close = line.indexOf(')');
        if (close !== -1) {
          addEntries(line.slice(0, close));
          inUse = false;
        } else {
          addEntries(line);
        }
        continue;
      }
      const block = /^use\s*\((.*)$/u.exec(line);
      if (block) {
        const rest = block[1]!;
        const close = rest.indexOf(')');
        if (close !== -1) {
          addEntries(rest.slice(0, close));
        } else {
          addEntries(rest);
          inUse = true;
        }
        continue;
      }
      const single = /^use\s+(.+)$/u.exec(line);
      if (single) addEntries(single[1]!);
    }
    if (hasUse) byDir.set(workDir, { file, modules: used });
  }
  return byDir;
}

/** Finds the nearest enclosing `go.work` for `folder` (matching `cmd/go` workspace lookup). */
function enclosingWorkFile(
  folder: string,
  workFiles: ReadonlyMap<string, WorkFile>,
): WorkFile | null {
  if (workFiles.size === 0) return null;
  let dir = folder;
  while (true) {
    const found = workFiles.get(dir);
    if (found !== undefined) return found;
    if (dir === '.') return null;
    dir = posix.dirname(dir);
  }
}

function isDockerTestModule(modPath: string): boolean {
  return (
    modPath === 'github.com/testcontainers/testcontainers-go' ||
    modPath.startsWith('github.com/testcontainers/testcontainers-go/') ||
    modPath === 'github.com/ory/dockertest' ||
    modPath.startsWith('github.com/ory/dockertest/')
  );
}

/** Whether a module's tracked `go.mod` declares a dependency matching `predicate` in `require`. */
function requiresGoModule(
  modFolder: string,
  read: PresetProject['read'],
  predicate: (modPath: string) => boolean,
): boolean {
  const modFile = modFolder === '.' ? 'go.mod' : `${modFolder}/go.mod`;
  const text = read(modFile);
  if (text === null) return false;
  let inRequire = false;
  const checkLine = (body: string): boolean => {
    const token = body.trim().split(/\s+/u)[0];
    if (!token) return false;
    const unquoted =
      ((token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith('`') && token.endsWith('`'))) &&
      token.length >= 2
        ? token.slice(1, -1)
        : token;
    return predicate(unquoted);
  };
  for (const rawLine of text.split(/\r\n|\n|\r/u)) {
    const line = rawLine.replace(/\/\/.*$/u, '').trim();
    if (!line) continue;
    if (inRequire) {
      const close = line.indexOf(')');
      if (close !== -1) {
        if (checkLine(line.slice(0, close))) return true;
        inRequire = false;
      } else if (checkLine(line)) {
        return true;
      }
      continue;
    }
    const block = /^require\s*\((.*)$/u.exec(line);
    if (block) {
      const rest = block[1]!;
      const close = rest.indexOf(')');
      if (close !== -1) {
        if (checkLine(rest.slice(0, close))) return true;
      } else {
        if (checkLine(rest)) return true;
        inRequire = true;
      }
      continue;
    }
    const single = /^require\s+(.+)$/u.exec(line);
    if (single && checkLine(single[1]!)) return true;
  }
  return false;
}

/** Whether a module's tracked `go.mod` declares a Docker-based test library in `require`. */
function requiresDockerTestModule(modFolder: string, read: PresetProject['read']): boolean {
  return requiresGoModule(modFolder, read, isDockerTestModule);
}

/** Read the target of this module and the nearest workspace, without starting Go. */
function olderGoTarget(folder: string, tracked: ReadonlySet<string>, read: PresetProject['read']) {
  const older = (file: string) =>
    /^[ \t]*go[ \t]+1\.(?:[0-9]|1[0-9])(?:\.\d+)?[ \t]*(?:\/\/.*)?$/mu.test(read(file) ?? '');
  const moduleFile = posix.join(folder, 'go.mod');
  if (tracked.has(moduleFile) && older(moduleFile)) return true;
  let dir = folder;
  for (;;) {
    const workspace = posix.join(dir, 'go.work');
    if (tracked.has(workspace)) return older(workspace);
    const parent = posix.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** Tool prerequisites and asset generation outside a direct go test. */
export function goSetupNotes(
  configured: readonly PresetCommand[],
  paths: readonly string[],
  read: PresetProject['read'],
): readonly string[] {
  if (!configured.some(({ tool }) => tool === 'go')) return [];
  const tracked = new Set(paths);
  const notes: string[] = [];
  let versionNoted = false;
  const seen = new Set<string>();
  for (const { tool, args = [], cwd = '.' } of configured) {
    if (tool !== 'go') continue;
    const change = args[0] === '-C';
    if (args[change ? 2 : 0] !== 'test') continue;
    const folder = posix.join(cwd, change ? args[1]! : '.');
    if (seen.has(folder)) continue;
    seen.add(folder);
    if (!versionNoted && olderGoTarget(folder, tracked, read)) {
      notes.push(
        'Run `go version` to check that Go 1.20 or newer is on PATH for verification, even when the project targets an older release.',
      );
      versionNoted = true;
    }
    const file = posix.join(folder, 'build.go');
    if (!tracked.has(file)) continue;
    const source = stripGoCommentsAndStrings(read(file) ?? '', true);
    if (
      !/^[ \t]*package[ \t]+main\b/mu.test(source) ||
      !/^[ \t]*func[ \t]+main[ \t]*\([ \t]*\)/mu.test(source) ||
      !/^[ \t]*case[ \t]+"assets"[ \t]*:/mu.test(source) ||
      !/^[ \t]*case[ \t]+"test"[ \t]*:/mu.test(source)
    )
      continue;
    const dir = folder === '.' ? '' : shellWord('./' + folder);
    const prep =
      dir === null
        ? 'use the asset step in ' + JSON.stringify(file)
        : 'run `go' + (dir ? ' -C ' + dir : '') + ' run build.go assets`';
    notes.push(
      `Temrax calls go test directly. If tests need generated assets, ${prep} in each new worktree and after changing the assets.`,
    );
  }
  const python = goPythonNote(configured, { paths, read });
  if (python) notes.push(python);
  return notes;
}

const MAX_COMMAND_ARGS = 64;
const MAX_COMMANDS = 64;
const MAX_ARG_LENGTH = 512;

export function commands(project: PresetProject): PresetAnswer {
  const workFiles = workFilesOf(project);
  const commands: PresetCommand[] = [];
  const untested: string[] = [];
  const suiteNotRun: (NotRun | ExcludedSuite)[] = [];
  const allCustomTags = new Map<string, TagFolders>();
  const allSwitchedOffTags = new Map<string, SwitchedOffTagFolders>();
  let needsDockerHost = false;

  for (const mod of modulesOf(project)) {
    const work = enclosingWorkFile(mod.folder, workFiles);
    const hasTests =
      mod.tested ||
      mod.notRun.length > 0 ||
      mod.customTags.size > 0 ||
      mod.switchedOffTags.size > 0;
    if (work !== null && !work.modules.has(mod.folder)) {
      if (hasTests) {
        suiteNotRun.push({
          folder: mod.folder,
          file: work.file,
          reason: `is not listed in ${work.file}`,
        });
      }
      continue;
    }
    for (const [tag, { detail, filesByFolder }] of mod.switchedOffTags) {
      const target = allSwitchedOffTags.get(tag) ?? {
        detail,
        filesByFolder: new Map<string, string>(),
      };
      for (const [dir, file] of filesByFolder) recordTagFolder(target.filesByFolder, dir, file);
      allSwitchedOffTags.set(tag, target);
    }
    for (const [tag, { filesByFolder }] of mod.customTags) {
      const target = allCustomTags.get(tag) ?? { filesByFolder: new Map<string, string>() };
      for (const [dir, file] of filesByFolder) recordTagFolder(target.filesByFolder, dir, file);
      allCustomTags.set(tag, target);
    }
    suiteNotRun.push(...mod.notRun);
    if (!mod.tested) {
      if (mod.withoutTests) untested.push(mod.folder);
      continue;
    }
    if (/[{}\\]/u.test(mod.folder))
      return `Cannot use Go module folder "${mod.folder}". Name the command with --test-command, --test-format go-json and --test-reports stdout.`;
    if (mod.patterns.some((pattern) => pattern.length > MAX_ARG_LENGTH))
      return `Cannot use Go package pattern in "${mod.folder}" because a package path exceeds ${MAX_ARG_LENGTH} characters. Name the command with --test-command, --test-format go-json and --test-reports stdout.`;
    if (!needsDockerHost && requiresDockerTestModule(mod.folder, project.read)) {
      needsDockerHost = true;
    }
    const prefixArgs = [
      ...(mod.folder === '.' ? [] : ['-C', mod.folder]),
      'test',
      '-json',
      '-count=1',
      '-run=.',
      '-skip=',
      '-short=false',
      ...(mod.tags.length > 0 ? ['-tags', mod.tags.join(',')] : []),
    ];
    const maxPatterns = MAX_COMMAND_ARGS - prefixArgs.length;
    for (let offset = 0; offset < mod.patterns.length; offset += maxPatterns) {
      if (commands.length >= MAX_COMMANDS) {
        return `Found more than ${MAX_COMMANDS} Go test commands, and Temrax runs at most ${MAX_COMMANDS}. Name the commands with --test-command, --test-format go-json and --test-reports stdout.`;
      }
      commands.push({
        name: 'go-' + (commands.length + 1),
        tool: 'go',
        args: [...prefixArgs, ...mod.patterns.slice(offset, offset + maxPatterns)],
        format: 'go-json',
        reports: 'stdout',
      });
    }
  }

  const notRun: NotRun[] = [];
  for (const [tag, { detail, filesByFolder }] of [...allSwitchedOffTags.entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const sorted = [...filesByFolder.keys()].sort();
    const first = sorted[0]!;
    const extra = sorted.length > 1 ? ` (${sorted.length} folders)` : '';
    notRun.push({
      folder: first,
      file: filesByFolder.get(first)!,
      reason: `is switched off by the tag "${tag}"${extra}, which setup adds ${detail}`,
    });
  }
  for (const [tag, { filesByFolder }] of [...allCustomTags.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const sorted = [...filesByFolder.keys()].sort();
    const first = sorted[0]!;
    const extra = sorted.length > 1 ? ` (${sorted.length} folders)` : '';
    notRun.push({
      folder: first,
      file: filesByFolder.get(first)!,
      reason: `requires build tag "${tag}"${extra}, which default go test does not set`,
    });
  }
  const variables = commands.length
    ? needsDockerHost
      ? [...environment, 'DOCKER_HOST']
      : environment
    : [];
  const defaults = [
    ...commands.map((command) => goOption(command.args ?? [])),
    ...variables.map((name) => `--test-environment ${name}`),
  ];
  for (const suite of suiteNotRun) {
    notRun.push(
      'reason' in suite
        ? suite
        : {
            folder: suite.folder,
            file: suite.file,
            reason: suiteAdvice(suite, defaults),
          },
    );
  }

  return {
    commands,
    environment: variables,
    ...(untested.length ? { withoutTests: untested } : {}),
    ...(notRun.length ? { notRun } : {}),
  };
}
