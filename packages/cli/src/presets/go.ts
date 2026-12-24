import { posix } from 'node:path';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Go';
export const markers = ['go.mod', 'go.work'];

const environment = ['GOPATH', 'GOMODCACHE', 'GOCACHE', 'GOPRIVATE', 'XDG_CACHE_HOME', 'APPDATA'];

// Go test functions executed by `go test -run=.`: Test* (except TestMain), Example*, Fuzz*.
// A following letter must not be lowercase a-z (matching cmd/go's isTest rule).
const runnableGoTest =
  /^[ \t]*func[ \t]+(?:Test(?!Main\b)(?:[^a-z(\s][^(\s]*)?|Example(?:[^a-z(\s][^(\s]*)?|Fuzz(?:[^a-z(\s][^(\s]*)?)[ \t]*\(/mu;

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

function stripGoCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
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
      const quote = ch;
      i += 1;
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === quote) i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const hasRunnableGoTest = (source: string) =>
  runnableGoTest.test(stripGoCommentsAndStrings(source));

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
 * Custom positive build tag required by a file (such as `//go:build integration`), or `null` when
 * the file compiles under default `go test` (including OS/arch/go1.x and negated tags like `!frps`).
 */
function requiredCustomTag(
  constraint: string | null,
  activeTags: ReadonlySet<string>,
): string | null {
  if (constraint === null) return null;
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
    if (customInBranch.length === 0) return null;
    needed.push(customInBranch[0]!);
  }
  return needed[0] ?? null;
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

/**
 * Finds negated build tags whose `//go:embed` target is untracked while a sibling file in the same
 * package provides the positive-tag stub (for example `//go:build !noweb` + `//go:embed dist`
 * beside `//go:build noweb`).
 */
function fallbackEmbedTags(
  moduleFolder: string,
  moduleFiles: readonly string[],
  read: PresetProject['read'],
): readonly string[] {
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
  const tags = new Set<string>();
  for (const [dir, files] of goByDir) {
    if (files.length < 2) continue;
    const stubs = new Set<string>();
    const missingNegated: string[] = [];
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
      if (embeds.some((pattern) => !embedPatternTracked(dir, pattern, relPaths))) {
        missingNegated.push(neg);
      }
    }
    for (const tag of missingNegated) {
      if (stubs.has(tag)) tags.add(tag);
    }
  }
  return [...tags].sort();
}

const e2eRootOf = (relPath: string): string | null => {
  const parts = posix.dirname(relPath).split('/');
  const index = parts.findIndex((segment) => segment.toLowerCase() === 'e2e');
  return index === -1 ? null : parts.slice(0, index + 1).join('/');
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

interface ModuleSummary {
  readonly folder: string;
  readonly tags: readonly string[];
  readonly patterns: readonly string[];
  readonly tested: boolean;
  readonly notRun: readonly NotRun[];
}

// ./... stops at the next go.mod. Only the nearest module owns a file.
function modulesOf({ paths, read }: PresetProject): readonly ModuleSummary[] {
  const own = paths.filter(
    (path) => !/(?:^|\/)(?:vendor|testdata|node_modules|[._][^/]*)\//u.test(path),
  );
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
    const tags = fallbackEmbedTags(folder, files, read);
    const activeTags = new Set(tags);
    const unitRelFiles: string[] = [];
    const e2eFilesByRoot = new Map<string, string[]>();
    const notRun: NotRun[] = [];
    const seenTagNotRun = new Set<string>();

    for (const file of files) {
      if (!/^[^._].*_test\.go$/u.test(posix.basename(file))) continue;
      const source = read(file);
      if (source !== null && !hasRunnableGoTest(source)) continue;
      const rel = prefix ? file.slice(prefix.length) : file;
      const tag = source === null ? null : requiredCustomTag(buildConstraintOf(source), activeTags);
      if (tag !== null) {
        const testFolder = posix.dirname(file);
        const key = `${testFolder}\0${tag}`;
        if (!seenTagNotRun.has(key)) {
          seenTagNotRun.add(key);
          notRun.push({
            folder: testFolder,
            file,
            reason: `requires build tag "${tag}", which default go test does not set`,
          });
        }
        continue;
      }
      const e2eRoot = e2eRootOf(rel);
      if (e2eRoot !== null) {
        const list = e2eFilesByRoot.get(e2eRoot) ?? [];
        list.push(file);
        e2eFilesByRoot.set(e2eRoot, list);
      } else {
        unitRelFiles.push(rel);
      }
    }

    const e2eCount = [...e2eFilesByRoot.values()].reduce((sum, list) => sum + list.length, 0);
    if (unitRelFiles.length > 0 && e2eCount > 0 && unitRelFiles.length >= e2eCount) {
      const e2eRoots = new Set(e2eFilesByRoot.keys());
      for (const [e2eRoot, list] of [...e2eFilesByRoot.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        notRun.push({
          folder: posix.join(folder, e2eRoot),
          file: list[0]!,
          reason: 'holds end-to-end tests that default go test does not run',
        });
      }
      summaries.push({
        folder,
        tags,
        patterns: packagePatternsExcluding(unitRelFiles, e2eRoots),
        tested: true,
        notRun,
      });
      continue;
    }

    const tested = unitRelFiles.length > 0 || e2eCount > 0;
    summaries.push({ folder, tags, patterns: ['./...'], tested, notRun });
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
    const addEntry = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      hasUse = true;
      let value = trimmed;
      if (
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
        (value.startsWith('`') && value.endsWith('`') && value.length >= 2)
      ) {
        value = value.slice(1, -1);
      }
      const joined = posix.join(workDir, value.replaceAll('\\', '/'));
      const normalized = posix.normalize(joined).replace(/\/+$/u, '') || '.';
      if (normalized === '..' || normalized.startsWith('../')) return;
      used.add(normalized);
    };
    let inUse = false;
    for (const rawLine of text.split(/\r\n|\n|\r/u)) {
      const line = rawLine.replace(/\/\/.*$/u, '').trim();
      if (!line) continue;
      if (inUse) {
        const close = line.indexOf(')');
        if (close !== -1) {
          addEntry(line.slice(0, close));
          inUse = false;
        } else {
          addEntry(line);
        }
        continue;
      }
      const block = /^use\s*\((.*)$/u.exec(line);
      if (block) {
        const rest = block[1]!;
        const close = rest.indexOf(')');
        if (close !== -1) {
          addEntry(rest.slice(0, close));
        } else {
          addEntry(rest);
          inUse = true;
        }
        continue;
      }
      const single = /^use\s+(.+)$/u.exec(line);
      if (single) addEntry(single[1]!);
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

export function commands(project: PresetProject): PresetAnswer {
  const workFiles = workFilesOf(project);
  const commands: PresetCommand[] = [];
  const untested: string[] = [];
  const notRun: NotRun[] = [];
  for (const mod of modulesOf(project)) {
    const work = enclosingWorkFile(mod.folder, workFiles);
    if (work !== null && !work.modules.has(mod.folder)) {
      if (mod.tested || mod.notRun.length > 0) {
        notRun.push({
          folder: mod.folder,
          file: work.file,
          reason: `is not listed in ${work.file}`,
        });
      }
      continue;
    }
    notRun.push(...mod.notRun);
    if (!mod.tested) {
      untested.push(mod.folder);
      continue;
    }
    if (/[{}\\]/u.test(mod.folder))
      return `Cannot use Go module folder "${mod.folder}". Name the command with --test-command, --test-format go-json and --test-reports stdout.`;
    commands.push({
      name: 'go-' + (commands.length + 1),
      tool: 'go',
      args: [
        ...(mod.folder === '.' ? [] : ['-C', mod.folder]),
        'test',
        '-json',
        '-count=1',
        '-run=.',
        '-skip=',
        '-short=false',
        ...(mod.tags.length > 0 ? ['-tags', mod.tags.join(',')] : []),
        ...mod.patterns,
      ],
      format: 'go-json',
      reports: 'stdout',
    });
  }
  return {
    commands,
    environment: commands.length ? environment : [],
    ...(untested.length ? { withoutTests: untested } : {}),
    ...(notRun.length ? { notRun } : {}),
  };
}
