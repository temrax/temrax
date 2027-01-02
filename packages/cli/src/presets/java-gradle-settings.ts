// Static inspection of Gradle `settings.gradle(.kts)` module inclusion and Java/JS frontend test
// overlap (`docs/technologies/java.md`). Build files are read as text and never evaluated.
import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { below } from '../commands/patterns.ts';
import { shellWord } from '../shell-word.ts';
import type { NotRun, PresetProject } from './types.ts';

const isModuleFolder = (folder: string) => !/(?:^|\/)src(?:\/|$)/u.test(folder);
const gradleTestSource =
  /^(?:(.*?)\/)?src\/test\/(?:java\/.*\.(?:java|kt)|kotlin\/.*\.kt|groovy\/.*\.groovy)$/u;
const versionCatalog = /^gradle\/([^/]+)\.versions\.toml$/u;

const IGNORED_BLOCKS = new Set([
  'pluginManagement',
  'dependencyResolutionManagement',
  'buildCache',
  'toolchainManagement',
  'buildscript',
  'gradleEnterprise',
  'develocity',
  'sourceControl',
]);

const SAFE_SETTINGS_PLUGINS = new Set([
  'com.gradle.develocity',
  'com.gradle.enterprise',
  'com.gradle.common-custom-user-data-gradle-plugin',
  'org.gradle.toolchains.foojay-resolver',
  'org.gradle.toolchains.foojay-resolver-convention',
]);

// Schema `modulePattern` caps `modules` at 64 items (Gradle uses 4 base patterns, leaving 60)
// and forbids control characters, backslashes, wildcards-like chars and brackets in folder names.
const MAX_GRADLE_EXCLUSIONS = 60;
const VALID_EXCLUSION_FOLDER =
  /^(?=.{1,511}$)(?:\.|(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+(?:\/(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:?"<>|{}[\]]+)*)$/u;

const CONDITIONAL_KEYWORDS = new Set(['if', 'else', 'when', 'switch', 'try', 'catch']);
const LOOP_KEYWORDS = new Set([
  'for',
  'while',
  'each',
  'forEach',
  'eachDir',
  'eachFile',
  'eachLine',
  'walk',
  'walkTopDown',
  'visit',
  'listFiles',
  'filter',
  'map',
  'collect',
]);
const FILE_FILTER_BLOCKS = new Set(['fileTree', 'matching', 'copy', 'copySpec']);

type Token =
  | { readonly kind: 'ident'; readonly value: string; readonly line: number }
  | {
      readonly kind: 'string';
      readonly value: string;
      readonly dynamic: boolean;
      readonly line: number;
    }
  | { readonly kind: 'punct'; readonly value: string; readonly line: number };

export function tokenizeGradle(source: string): readonly Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === ' ' || ch === '\t') {
      i += 1;
      continue;
    }
    if (ch === '\\' && (source[i + 1] === '\n' || source.slice(i + 1, i + 3) === '\r\n')) {
      i += source[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const startLine = line;
      if (source[i + 1] === quote && source[i + 2] === quote) {
        i += 3;
        let value = '';
        let dynamic = false;
        while (
          i < source.length &&
          !(source[i] === quote && source[i + 1] === quote && source[i + 2] === quote)
        ) {
          const cur = source[i]!;
          if (cur === '\n') line += 1;
          if (quote === '"' && cur === '\\' && i + 1 < source.length) {
            value += source[i + 1]!;
            i += 2;
            continue;
          }
          if (quote === '"' && cur === '$') dynamic = true;
          value += cur;
          i += 1;
        }
        i += 3;
        tokens.push({ kind: 'string', value, dynamic, line: startLine });
        continue;
      }
      i += 1;
      let value = '';
      let dynamic = false;
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        const cur = source[i]!;
        if (cur === '\\' && i + 1 < source.length) {
          value += source[i + 1]!;
          i += 2;
          continue;
        }
        if (quote === '"' && cur === '$') dynamic = true;
        value += cur;
        i += 1;
      }
      if (source[i] === quote) i += 1;
      tokens.push({ kind: 'string', value, dynamic, line: startLine });
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_$]/u.test(source[end]!)) end += 1;
      tokens.push({ kind: 'ident', value: source.slice(i, end), line });
      i = end;
      continue;
    }
    tokens.push({ kind: 'punct', value: ch, line });
    i += 1;
  }
  return tokens;
}

function normalizeGradlePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/^:+|:+$/gu, '');
  if (!cleaned) return null;
  return ':' + cleaned;
}

function normalizeRelativeDir(raw: string): string | null {
  const normalized = posix.normalize(raw.trim().replaceAll('\\', '/')).replace(/\/+$/u, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
    return null;
  if (normalized.startsWith('/')) return null;
  return normalized;
}

function skipBalancedResult(
  tokens: readonly Token[],
  start: number,
  open: string,
  close: string,
): { readonly next: number; readonly closed: boolean } {
  if (tokens[start]?.kind !== 'punct' || tokens[start]?.value !== open) {
    return { next: start, closed: true };
  }
  let depth = 1;
  let index = start + 1;
  while (index < tokens.length && depth > 0) {
    const token = tokens[index]!;
    if (token.kind === 'punct') {
      if (token.value === open) depth += 1;
      else if (token.value === close) depth -= 1;
    }
    index += 1;
  }
  return { next: index, closed: depth === 0 };
}

function skipBalanced(
  tokens: readonly Token[],
  start: number,
  open: string,
  close: string,
): number {
  return skipBalancedResult(tokens, start, open, close).next;
}

function parseProjectDirAssignment(
  tokens: readonly Token[],
  projectDirIndex: number,
): { readonly projectPath: string; readonly dir: string; readonly nextIndex: number } | null {
  // Expected before `.projectDir`: `project('<path>')` or `findProject('<path>')` (with optional `?.`).
  let dot = projectDirIndex - 1;
  if (tokens[dot]?.kind === 'punct' && tokens[dot]?.value === '.') dot -= 1;
  if (tokens[dot]?.kind === 'punct' && tokens[dot]?.value === '?') dot -= 1;
  if (tokens[dot]?.kind !== 'punct' || tokens[dot]?.value !== ')') return null;
  const pathTok = tokens[dot - 1];
  const openTok = tokens[dot - 2];
  const fnTok = tokens[dot - 3];
  if (
    pathTok?.kind !== 'string' ||
    pathTok.dynamic ||
    openTok?.kind !== 'punct' ||
    openTok.value !== '(' ||
    fnTok?.kind !== 'ident' ||
    (fnTok.value !== 'project' && fnTok.value !== 'findProject')
  )
    return null;
  const projectPath = normalizeGradlePath(pathTok.value);
  if (!projectPath) return null;

  const eq = tokens[projectDirIndex + 1];
  if (eq?.kind !== 'punct' || eq.value !== '=') return null;
  let rhs = projectDirIndex + 2;
  if (tokens[rhs]?.kind === 'ident' && tokens[rhs]?.value === 'new') rhs += 1;

  // `file('dir')`, `File('dir')`, `File(rootDir, 'dir')`, `File(settingsDir, 'dir')`
  const head = tokens[rhs];
  if (head?.kind === 'ident' && (head.value === 'file' || head.value === 'File')) {
    if (tokens[rhs + 1]?.kind === 'punct' && tokens[rhs + 1]?.value === '(') {
      const close = skipBalanced(tokens, rhs + 1, '(', ')');
      const inner = tokens.slice(rhs + 2, close - 1);
      if (inner.length === 1 && inner[0]?.kind === 'string' && !inner[0].dynamic) {
        const dir = normalizeRelativeDir(inner[0].value);
        return dir ? { projectPath, dir, nextIndex: close } : null;
      }
      if (
        inner.length === 3 &&
        inner[0]?.kind === 'ident' &&
        (inner[0].value === 'rootDir' || inner[0].value === 'settingsDir') &&
        inner[1]?.kind === 'punct' &&
        inner[1].value === ',' &&
        inner[2]?.kind === 'string' &&
        !inner[2].dynamic
      ) {
        const dir = normalizeRelativeDir(inner[2].value);
        return dir ? { projectPath, dir, nextIndex: close } : null;
      }
      return null;
    }
    // Groovy `file 'dir'` without parentheses.
    const arg = tokens[rhs + 1];
    if (arg?.kind === 'string' && !arg.dynamic && arg.line === head.line) {
      const dir = normalizeRelativeDir(arg.value);
      return dir ? { projectPath, dir, nextIndex: rhs + 2 } : null;
    }
    return null;
  }

  // `rootDir.resolve("dir")` / `settingsDir.resolve("dir")`
  const resolveArg = tokens[rhs + 4];
  if (
    head?.kind === 'ident' &&
    (head.value === 'rootDir' || head.value === 'settingsDir') &&
    tokens[rhs + 1]?.kind === 'punct' &&
    tokens[rhs + 1]?.value === '.' &&
    tokens[rhs + 2]?.kind === 'ident' &&
    tokens[rhs + 2]?.value === 'resolve' &&
    tokens[rhs + 3]?.kind === 'punct' &&
    tokens[rhs + 3]?.value === '(' &&
    resolveArg?.kind === 'string' &&
    !resolveArg.dynamic &&
    tokens[rhs + 5]?.kind === 'punct' &&
    tokens[rhs + 5]?.value === ')'
  ) {
    const dir = normalizeRelativeDir(resolveArg.value);
    return dir ? { projectPath, dir, nextIndex: rhs + 6 } : null;
  }

  return null;
}

export interface GradleSettingsSummary {
  readonly file: string;
  readonly dynamic: boolean;
  readonly projectDirs: ReadonlyMap<string, string>;
  readonly unconditionalDirs: ReadonlySet<string>;
  readonly conditionalDirs: ReadonlySet<string>;
  readonly includedBuilds: ReadonlySet<string>;
}

type BlockKind = 'ignored' | 'plugins' | 'conditional' | 'loop' | 'fileFilter' | 'other';

function addProjectDirs(
  projectPath: string,
  projectDirs: ReadonlyMap<string, string>,
  target: Set<string>,
): void {
  const mapped = projectDirs.get(projectPath);
  const rawSegments = projectPath.slice(1).split(':');
  if (mapped !== undefined) {
    target.add(mapped);
  } else {
    target.add(rawSegments.join('/'));
  }
  // Gradle implicitly creates ancestor subprojects for nested paths such as `:platform:plugin`,
  // even when the child itself remaps `projectDir`.
  for (let i = 1; i < rawSegments.length; i += 1) {
    const ancestorPath = ':' + rawSegments.slice(0, i).join(':');
    const ancestorMapped = projectDirs.get(ancestorPath);
    target.add(ancestorMapped ?? rawSegments.slice(0, i).join('/'));
  }
}

interface ParsedInclude {
  readonly paths: readonly string[];
  readonly dynamic: boolean;
  readonly nextIndex: number;
}

function parseIncludeCall(tokens: readonly Token[], includeIndex: number): ParsedInclude | null {
  const token = tokens[includeIndex]!;
  const next = tokens[includeIndex + 1];
  if (!next) return null;
  if (next.kind === 'punct' && (next.value === '=' || next.value === ':')) return null;

  if (next.kind === 'punct' && next.value === '(') {
    const balanced = skipBalancedResult(tokens, includeIndex + 1, '(', ')');
    if (!balanced.closed) return { paths: [], dynamic: true, nextIndex: balanced.next };
    const close = balanced.next;
    const inner = tokens.slice(includeIndex + 2, close - 1);
    const paths: string[] = [];
    let dynamic = false;
    let group: Token[] = [];
    const flush = () => {
      if (group.length === 0) return;
      if (group.length === 1 && group[0]!.kind === 'string' && !group[0]!.dynamic) {
        const path = normalizeGradlePath(group[0]!.value);
        if (path) paths.push(path);
        else dynamic = true;
      } else {
        dynamic = true;
      }
      group = [];
    };
    let depth = 0;
    for (const item of inner) {
      if (item.kind === 'punct') {
        if (item.value === '(' || item.value === '[' || item.value === '{') depth += 1;
        else if (item.value === ')' || item.value === ']' || item.value === '}') depth -= 1;
        else if (item.value === ',' && depth === 0) {
          flush();
          continue;
        }
      }
      group.push(item);
    }
    flush();
    return { paths, dynamic, nextIndex: close };
  }

  // Groovy paren-less `include ':a', ':b'` (may continue onto the next line after `,`).
  if (next.line !== token.line) return null;
  let cursor = includeIndex + 1;
  let currentLine = token.line;
  let expectArg = true;
  let validArgs = true;
  const paths: string[] = [];
  while (cursor < tokens.length) {
    const cur = tokens[cursor]!;
    if (cur.kind === 'punct' && (cur.value === ';' || cur.value === '{' || cur.value === '}'))
      break;
    if (expectArg) {
      if (cur.kind === 'string' && !cur.dynamic) {
        const path = normalizeGradlePath(cur.value);
        if (path) paths.push(path);
        else validArgs = false;
        currentLine = cur.line;
        expectArg = false;
        cursor += 1;
        continue;
      }
      validArgs = false;
      break;
    }
    if (cur.kind === 'punct' && cur.value === ',') {
      currentLine = cur.line;
      expectArg = true;
      cursor += 1;
      continue;
    }
    if (cur.line > currentLine) break;
    validArgs = false;
    break;
  }
  return { paths, dynamic: !validArgs || paths.length === 0, nextIndex: cursor };
}

export function inspectGradleSettings(project: PresetProject): GradleSettingsSummary | null {
  const file = project.paths.includes('settings.gradle')
    ? 'settings.gradle'
    : project.paths.includes('settings.gradle.kts')
      ? 'settings.gradle.kts'
      : null;
  if (file === null) return null;
  const raw = project.read(file);
  if (raw === null) {
    return {
      file,
      dynamic: true,
      projectDirs: new Map(),
      unconditionalDirs: new Set(),
      conditionalDirs: new Set(),
      includedBuilds: new Set(),
    };
  }

  const tokens = tokenizeGradle(raw);
  const stack: BlockKind[] = [];
  const unconditionalProjects = new Set<string>();
  const conditionalProjects = new Set<string>();
  const projectDirs = new Map<string, string>();
  const includedBuilds = new Set<string>();
  let dynamic = false;
  let nextBlockKind: BlockKind | null = null;
  let pendingControl: { readonly kind: 'conditional' | 'loop'; bodyLine: number | null } | null =
    null;

  const hasBlock = (kind: BlockKind) => stack.includes(kind);
  const isTopLevel = () => stack.length === 0 && pendingControl === null;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (pendingControl !== null) {
      if (token.kind === 'punct' && token.value === '{') {
        // Opening brace belongs to the pending control header.
      } else if (pendingControl.bodyLine === null) {
        pendingControl.bodyLine = token.line;
      } else if (token.line > pendingControl.bodyLine) {
        pendingControl = null;
      }
    }

    if (token.kind === 'punct') {
      if (token.value === '{') {
        const blockKind = nextBlockKind ?? (pendingControl ? pendingControl.kind : 'other');
        // An unknown top-level DSL block (such as `javaModules {`, `micronautBuild {`, `projects {`)
        // can register modules through a convention plugin or script helper.
        if (stack.length === 0 && blockKind === 'other') dynamic = true;
        stack.push(blockKind);
        nextBlockKind = null;
        pendingControl = null;
        continue;
      }
      if (token.value === '}') {
        stack.pop();
        nextBlockKind = null;
        pendingControl = null;
        continue;
      }
      if (token.value === ';') {
        pendingControl = null;
        nextBlockKind = null;
      }
      continue;
    }

    if (token.kind !== 'ident') continue;

    // `includeBuild` may appear inside `pluginManagement { ... }` or at top level.
    if (token.value === 'includeBuild') {
      const next = tokens[i + 1];
      if (next?.kind === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        if (arg?.kind === 'string' && !arg.dynamic) {
          const dir = normalizeRelativeDir(arg.value);
          if (dir) includedBuilds.add(dir);
        }
      } else if (next?.kind === 'string' && !next.dynamic && next.line === token.line) {
        const dir = normalizeRelativeDir(next.value);
        if (dir) includedBuilds.add(dir);
      }
      continue;
    }

    if (hasBlock('ignored')) continue;

    // Inside top-level `plugins { ... }`, any plugin outside the short safe list (or any alias /
    // dynamic plugin id) may register Gradle subprojects dynamically.
    if (hasBlock('plugins')) {
      if (token.value === 'id') {
        const next = tokens[i + 1];
        const arg = next?.kind === 'punct' && next.value === '(' ? tokens[i + 2] : next;
        if (arg?.kind !== 'string' || arg.dynamic || !SAFE_SETTINGS_PLUGINS.has(arg.value)) {
          dynamic = true;
        }
      } else if (token.value === 'alias') {
        dynamic = true;
      }
      continue;
    }

    if (token.value === 'plugins' && stack.length === 0) {
      nextBlockKind = 'plugins';
      continue;
    }
    if (IGNORED_BLOCKS.has(token.value)) {
      nextBlockKind = 'ignored';
      continue;
    }
    if (FILE_FILTER_BLOCKS.has(token.value)) {
      nextBlockKind = 'fileFilter';
      continue;
    }
    if (CONDITIONAL_KEYWORDS.has(token.value)) {
      let after = i + 1;
      if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '(') {
        const balanced = skipBalancedResult(tokens, i + 1, '(', ')');
        if (!balanced.closed) dynamic = true;
        after = balanced.next;
      }
      if (tokens[after]?.kind === 'punct' && tokens[after]?.value === '{') {
        nextBlockKind = 'conditional';
        i = after - 1;
      } else if (!(
        token.value === 'else' &&
        tokens[after]?.kind === 'ident' &&
        tokens[after]?.value === 'if'
      )) {
        pendingControl = { kind: 'conditional', bodyLine: null };
        i = after - 1;
      }
      continue;
    }
    if (LOOP_KEYWORDS.has(token.value)) {
      let after = i + 1;
      if (tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '(') {
        const balanced = skipBalancedResult(tokens, i + 1, '(', ')');
        if (!balanced.closed) dynamic = true;
        after = balanced.next;
      }
      if (tokens[after]?.kind === 'punct' && tokens[after]?.value === '{') {
        nextBlockKind = 'loop';
        i = after - 1;
      } else if (token.value === 'for' || token.value === 'while') {
        pendingControl = { kind: 'loop', bodyLine: null };
        i = after - 1;
      }
      continue;
    }

    if (token.value === 'apply') {
      const next = tokens[i + 1];
      const nextIdent =
        next?.kind === 'ident'
          ? next.value
          : next?.kind === 'punct' && next.value === '(' && tokens[i + 2]?.kind === 'ident'
            ? tokens[i + 2]!.value
            : null;
      if (nextIdent === 'from' || nextIdent === 'plugin') {
        dynamic = true;
      }
      continue;
    }

    if (token.value === 'setProjectDir') {
      dynamic = true;
      continue;
    }

    if (
      token.value === 'projectDir' &&
      tokens[i + 1]?.kind === 'punct' &&
      tokens[i + 1]?.value === '='
    ) {
      if (isTopLevel()) {
        const parsed = parseProjectDirAssignment(tokens, i);
        if (parsed) {
          projectDirs.set(parsed.projectPath, parsed.dir);
          i = parsed.nextIndex - 1;
          continue;
        }
      }
      dynamic = true;
      continue;
    }

    if (token.value === 'include') {
      const prev = tokens[i - 1];
      const prevPrev = tokens[i - 2];
      const dotted = prev?.kind === 'punct' && prev.value === '.';
      if (hasBlock('fileFilter')) continue;
      if (dotted && !(prevPrev?.kind === 'ident' && prevPrev.value === 'settings')) {
        dynamic = true;
        continue;
      }
      const parsed = parseIncludeCall(tokens, i);
      if (parsed === null) continue;

      const scope: 'unconditional' | 'conditional' | 'dynamic' =
        hasBlock('loop') || hasBlock('other') || pendingControl?.kind === 'loop'
          ? 'dynamic'
          : hasBlock('conditional') || pendingControl?.kind === 'conditional'
            ? 'conditional'
            : 'unconditional';
      if (scope === 'dynamic' || parsed.dynamic) {
        dynamic = true;
      } else {
        const targetSet = scope === 'unconditional' ? unconditionalProjects : conditionalProjects;
        for (const path of parsed.paths) targetSet.add(path);
      }
      i = parsed.nextIndex - 1;
      pendingControl = null;
    }
  }

  for (const projectPath of projectDirs.keys()) {
    if (!unconditionalProjects.has(projectPath) && !conditionalProjects.has(projectPath)) {
      dynamic = true;
      break;
    }
  }

  const unconditionalDirs = new Set<string>();
  for (const path of unconditionalProjects) addProjectDirs(path, projectDirs, unconditionalDirs);
  const conditionalDirs = new Set<string>();
  for (const path of conditionalProjects) {
    const dirs = new Set<string>();
    addProjectDirs(path, projectDirs, dirs);
    for (const dir of dirs) if (!unconditionalDirs.has(dir)) conditionalDirs.add(dir);
  }
  return { file, dynamic, projectDirs, unconditionalDirs, conditionalDirs, includedBuilds };
}

export interface GradleModuleCoverage {
  readonly excludedModules: readonly string[];
  readonly notRun: readonly NotRun[];
  readonly unclearModules: readonly string[];
  readonly runs: boolean;
}

const insideAnyFolder = (folder: string, roots: ReadonlySet<string>) =>
  [...roots].some((root) => folder === root || folder.startsWith(`${root}/`));

export function gradleModuleCoverage(
  project: PresetProject,
  isUnitTest: (path: string) => boolean,
  unaskedIncludedBuilds: ReadonlySet<string> = new Set(),
): GradleModuleCoverage {
  const testFolders = [
    ...new Set(
      project.paths.flatMap((path) => {
        if (!isUnitTest(path)) return [];
        const match = gradleTestSource.exec(path);
        const folder = match?.[1] ?? '.';
        return isModuleFolder(folder) ? [folder] : [];
      }),
    ),
  ].sort();

  const summary = inspectGradleSettings(project);
  if (summary === null) {
    return {
      excludedModules: [],
      notRun: [],
      unclearModules: [],
      runs: testFolders.length > 0,
    };
  }

  const runningFolders: string[] = [];
  const candidates: { readonly folder: string; readonly notRunEntry?: NotRun }[] = [];
  const notRun: NotRun[] = [];
  const unclearModules: string[] = [];
  let runs = false;

  for (const folder of testFolders) {
    if (folder === '.' || folder === 'buildSrc' || folder.startsWith('buildSrc/')) {
      runningFolders.push(folder);
      runs = true;
      continue;
    }
    if (insideAnyFolder(folder, unaskedIncludedBuilds)) {
      candidates.push({ folder });
      continue;
    }
    if (insideAnyFolder(folder, summary.includedBuilds)) {
      runningFolders.push(folder);
      runs = true;
      continue;
    }
    if (summary.unconditionalDirs.has(folder)) {
      runningFolders.push(folder);
      runs = true;
      continue;
    }
    if (summary.conditionalDirs.has(folder)) {
      candidates.push({
        folder,
        notRunEntry: {
          folder,
          file: summary.file,
          reason: 'includes this module only conditionally, so it may not run',
        },
      });
      runs = true;
      continue;
    }
    if (!summary.dynamic) {
      candidates.push({
        folder,
        notRunEntry: {
          folder,
          file: summary.file,
          reason: 'does not include this module',
        },
      });
      continue;
    }
    runningFolders.push(folder);
    unclearModules.push(folder);
    runs = true;
  }

  // F3: never emit `"!folder"` when another running test folder lies below it, because
  // `takesOut` also frees every descendant of `folder`.
  // F2: keep folders required when their name fails schema `modulePattern` or when exclusions
  // would exceed the schema limit of 60 entries.
  const validCandidates: typeof candidates = [];
  for (const candidate of candidates) {
    const protectsRunningChild = runningFolders.some((child) =>
      child.startsWith(`${candidate.folder}/`),
    );
    if (protectsRunningChild || !VALID_EXCLUSION_FOLDER.test(candidate.folder)) {
      unclearModules.push(candidate.folder);
      runs = true;
      continue;
    }
    validCandidates.push(candidate);
  }

  const excludedModules: string[] = [];
  if (validCandidates.length > MAX_GRADLE_EXCLUSIONS) {
    for (const candidate of validCandidates) {
      unclearModules.push(candidate.folder);
      runs = true;
    }
  } else {
    for (const candidate of validCandidates) {
      excludedModules.push(`!${candidate.folder}`);
      if (candidate.notRunEntry) notRun.push(candidate.notRunEntry);
    }
  }

  return {
    excludedModules,
    notRun,
    unclearModules: [...new Set(unclearModules)].sort(),
    runs,
  };
}

const isMavenCommand = (command: TestCommandConfig) =>
  command.tool === 'mvn' || /(?:^|\/)mvnw(?:\.cmd|\.bat)?$/iu.test(command.tool);
const isGradleCommand = (command: TestCommandConfig) =>
  command.tool === 'gradle' || /(?:^|\/)gradlew(?:\.cmd|\.bat)?$/iu.test(command.tool);
const isJavaScriptCommand = (command: TestCommandConfig) =>
  /^(?:npm|pnpm|yarn|bun|npx|node)$/u.test(command.tool);

function stripGradleComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

const FRONTEND_GRADLE_PLUGINS =
  /(?:com\.github\.node-gradle\.node|com\.moowork\.node|org\.siouan\.frontend(?:-jdk\d+)?)/u;
const FRONTEND_GRADLE_TASKS =
  /\b(?:NpmTask|PnpmTask|YarnTask|NpxTask|NodeTask|BunTask|npm_run_\w+|pnpm_run_\w+|yarn_run_\w+|npm_test|pnpm_test|yarn_test)\b/u;
const FRONTEND_EXEC_COMMAND =
  /\b(?:commandLine|executable)\b[^\n]*["'](?:npm|pnpm|yarn|bun|npx|vitest|jest)["']/u;

function catalogFrontendAliases(
  paths: readonly string[],
  read: (path: string) => string | null,
): ReadonlySet<string> {
  const aliases = new Set<string>();
  for (const path of paths) {
    const match = versionCatalog.exec(path);
    if (!match) continue;
    const catalog = match[1]!;
    let inPlugins = false;
    for (const raw of (read(path) ?? '').split('\n')) {
      const line = raw.replace(/#.*$/u, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inPlugins = line === '[plugins]';
        continue;
      }
      if (!inPlugins) continue;
      const entry = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u.exec(line);
      if (!entry) continue;
      const id =
        /\bid\s*=\s*["']([^"']+)["']/u.exec(entry[2]!)?.[1] ??
        /^["']([^"':]+):[^"']+["']$/u.exec(entry[2]!.trim())?.[1];
      if (id && FRONTEND_GRADLE_PLUGINS.test(id)) {
        aliases.add(`${catalog}.plugins.${entry[1]!.replace(/[-_]/gu, '.')}`);
      }
    }
  }
  return aliases;
}

function gradleBuildRunsFrontend(text: string, frontendAliases: ReadonlySet<string>): boolean {
  for (const line of stripGradleComments(text).split('\n')) {
    if (/\bapply\s*\(\s*false\s*\)|\bapply\s+false\b/u.test(line)) continue;
    if (
      FRONTEND_GRADLE_PLUGINS.test(line) ||
      FRONTEND_GRADLE_TASKS.test(line) ||
      FRONTEND_EXEC_COMMAND.test(line)
    )
      return true;
    for (const match of line.matchAll(/\balias\s*\(?\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)/gu)) {
      if (frontendAliases.has(match[1]!)) return true;
    }
  }
  return false;
}

function relativeTo(base: string, target: string): string | null {
  if (base === '.') return target;
  if (target === base) return '.';
  return target.startsWith(`${base}/`) ? target.slice(base.length + 1) : null;
}

/** Gradle names tasks by project path, even when settings moves a project to another folder. */
function exclusionExample(summary: GradleSettingsSummary | null, folder: string): string {
  if (!summary || summary.dynamic) return '';
  const mapped = [...summary.projectDirs].filter(([, directory]) => directory === folder);
  if (mapped.length > 1) return '';
  const project = mapped[0]?.[0] ?? ':' + folder.replaceAll('/', ':');
  if (
    project
      .slice(1)
      .split(':')
      .some((part) => shellWord(part) !== part)
  )
    return '';
  return ` (for example -x ${project}:test)`;
}

const ANDROID_MANIFEST = /^(?:(.*?)\/)?src\/[^/]+\/AndroidManifest\.xml$/u;
const ANDROID_PLUGIN_ID =
  /^com\.android\.(?:application|library|test|dynamic-feature|kotlin\.multiplatform\.library)$/u;

function catalogAndroidAliases(
  paths: readonly string[],
  read: (path: string) => string | null,
): ReadonlySet<string> {
  const aliases = new Set<string>();
  for (const path of paths) {
    const match = versionCatalog.exec(path);
    if (!match) continue;
    const catalog = match[1]!;
    let inPlugins = false;
    for (const raw of (read(path) ?? '').split('\n')) {
      const line = raw.replace(/#.*$/u, '').trim();
      if (!line) continue;
      if (line.startsWith('[')) {
        inPlugins = line === '[plugins]';
        continue;
      }
      if (!inPlugins) continue;
      const entry = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/u.exec(line);
      if (!entry) continue;
      const id =
        /\bid\s*=\s*["']([^"']+)["']/u.exec(entry[2]!)?.[1] ??
        /^["']([^"':]+):[^"']+["']$/u.exec(entry[2]!.trim())?.[1];
      if (id && ANDROID_PLUGIN_ID.test(id)) {
        aliases.add(`${catalog}.plugins.${entry[1]!.replace(/[-_]/gu, '.')}`);
      }
    }
  }
  return aliases;
}

function hasAndroidModule(
  relPaths: readonly string[],
  readInGradle: (rel: string) => string | null,
): boolean {
  for (const rel of relPaths) {
    const manifest = ANDROID_MANIFEST.exec(rel);
    if (manifest && isModuleFolder(manifest[1] ?? '.')) return true;
  }
  const androidAliases = catalogAndroidAliases(relPaths, readInGradle);
  for (const rel of relPaths) {
    if (/(?:^|\/)src\//u.test(rel) || !/\.gradle(?:\.kts)?$/u.test(rel)) continue;
    const raw = readInGradle(rel);
    if (raw === null) continue;
    for (const line of stripGradleComments(raw).split('\n')) {
      if (/\bapply\s*\(\s*false\s*\)|\bapply\s+false\b/u.test(line)) continue;
      for (const match of line.matchAll(/\bid\s*\(?\s*["']([^"']+)["']/gu)) {
        if (ANDROID_PLUGIN_ID.test(match[1]!)) return true;
      }
      for (const match of line.matchAll(/\bapply\s*\(?\s*plugin\s*[:=]\s*["']([^"']+)["']/gu)) {
        if (ANDROID_PLUGIN_ID.test(match[1]!)) return true;
      }
      for (const match of line.matchAll(/\balias\s*\(?\s*([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)/gu)) {
        if (androidAliases.has(match[1]!)) return true;
      }
    }
  }
  return false;
}

/** One-line setup notes for Java frontend overlap and dynamic Gradle settings. */
export function javaSetupNotes(
  configured: readonly TestCommandConfig[],
  paths: readonly string[],
  read: (path: string) => string | null,
): readonly string[] {
  const notes: string[] = [];
  const jsCommands = configured.filter(isJavaScriptCommand);

  // 1. Maven frontend-maven-plugin alongside a JavaScript test command.
  const mavenCommands = configured.filter(isMavenCommand);
  if (mavenCommands.length > 0 && jsCommands.length > 0) {
    const hasFrontendPlugin = mavenCommands.some((command) => {
      const cwd = command.cwd ?? '.';
      return below(cwd, paths).some((rel) => {
        if (posix.basename(rel) !== 'pom.xml') return false;
        const full = cwd === '.' ? rel : `${cwd}/${rel}`;
        const text = (read(full) ?? '').replace(/<!--[\s\S]*?-->/gu, '');
        return /<artifactId>\s*frontend-maven-plugin\s*<\/artifactId>/u.test(text);
      });
    });
    if (hasFrontendPlugin) {
      notes.push(
        'Maven configures frontend-maven-plugin alongside the JavaScript test command, which may run frontend tests twice or modify files; pass the plugin skip flags in --test-command if needed.',
      );
    }
  }

  // 2. Gradle frontend overlap and dynamic settings.gradle(.kts) module inclusion.
  const gradleCommands = configured.filter(isGradleCommand);
  const gradleProjectDirs = [...new Set(gradleCommands.map((command) => command.cwd ?? '.'))];
  for (const gradleCwd of gradleProjectDirs) {
    const relPaths = below(gradleCwd, paths);
    const readInGradle = (rel: string) => read(gradleCwd === '.' ? rel : `${gradleCwd}/${rel}`);
    const summary = inspectGradleSettings({ paths: relPaths, read: readInGradle });

    if (jsCommands.length > 0) {
      const aliases = catalogFrontendAliases(relPaths, readInGradle);
      const overlapping: string[] = [];
      for (const js of jsCommands) {
        const jsCwd = js.cwd ?? '.';
        const relJs = relativeTo(gradleCwd, jsCwd);
        if (relJs === null) continue;
        if (
          relJs !== '.' &&
          summary !== null &&
          !summary.dynamic &&
          !summary.unconditionalDirs.has(relJs) &&
          !summary.conditionalDirs.has(relJs)
        )
          continue;
        const buildScript =
          relPaths.find(
            (path) =>
              path === (relJs === '.' ? 'build.gradle' : `${relJs}/build.gradle`) ||
              path === (relJs === '.' ? 'build.gradle.kts' : `${relJs}/build.gradle.kts`),
          ) ?? null;
        if (!buildScript) continue;
        if (gradleBuildRunsFrontend(readInGradle(buildScript) ?? '', aliases)) {
          overlapping.push(relJs);
        }
      }
      for (const folder of [...new Set(overlapping)].sort()) {
        if (folder === '.') {
          notes.push(
            'Gradle configures frontend tasks alongside the JavaScript test command, which may run frontend tests twice; exclude the frontend task in --test-command if needed.',
          );
        } else {
          const example = exclusionExample(summary, folder);
          notes.push(
            `Gradle includes module "${folder}" with frontend tasks alongside the JavaScript test command, which may run frontend tests twice; exclude its task${example} in --test-command if needed.`,
          );
        }
      }
    }

    if (summary !== null) {
      const coverage = gradleModuleCoverage({ paths: relPaths, read: readInGradle }, (path) =>
        gradleTestSource.test(path),
      );
      if (coverage.unclearModules.length > 0) {
        const file = gradleCwd === '.' ? summary.file : `${gradleCwd}/${summary.file}`;
        const quoted = coverage.unclearModules.map(
          (folder) => `"${gradleCwd === '.' ? folder : `${gradleCwd}/${folder}`}"`,
        );
        const list =
          quoted.length <= 5
            ? quoted.join(', ')
            : `${quoted.slice(0, 5).join(', ')} and ${quoted.length - 5} more`;
        notes.push(
          summary.dynamic
            ? `Gradle settings file "${file}" includes modules dynamically, so Temrax cannot verify statically whether ${list} ${coverage.unclearModules.length === 1 ? 'takes' : 'take'} part; if excluded at runtime, add "!<folder>" to "modules" in temrax.config.json.`
            : `Gradle settings file "${file}" leaves out ${list}, which Temrax kept required in temrax.config.json; adjust "modules" in temrax.config.json if needed.`,
        );
      }
    }

    // S4: flavored Android module running `test` runs every variant (each test reported per variant).
    const runsAllVariantsTest = gradleCommands.some(
      (command) =>
        (command.cwd ?? '.') === gradleCwd &&
        (command.args ?? []).some((arg) => arg === 'test' || arg.endsWith(':test')),
    );
    if (
      runsAllVariantsTest &&
      relPaths.some(
        (rel) =>
          /\.gradle(?:\.kts)?$/u.test(rel) &&
          /\b(?:productFlavors|flavorDimensions)\b/u.test(readInGradle(rel) ?? ''),
      )
    ) {
      notes.push(
        'Gradle task "test" runs every Android variant (each test class is reported once per variant); name one variant task with --test-command to run it once.',
      );
    }

    // Android Studio puts sdk.dir only in gitignored local.properties, which git worktree add does not copy.
    if (!relPaths.includes('local.properties') && hasAndroidModule(relPaths, readInGradle)) {
      notes.push(
        'Android builds in separate Git worktrees need ANDROID_HOME or ANDROID_SDK_ROOT set in the environment, because gitignored local.properties is not copied into new worktrees.',
      );
    }
  }

  // 3. Tracked POSIX wrapper (`./gradlew` / `./mvnw`) missing its Windows twin.
  for (const command of configured) {
    if (!command.tool.startsWith('./')) continue;
    const script = command.tool.slice(2);
    const lower = script.toLowerCase();
    if (lower !== 'gradlew' && lower !== 'mvnw') continue;
    const cwd = command.cwd ?? '.';
    const relPaths = below(cwd, paths);
    const relLower = new Set(relPaths.map((path) => path.toLowerCase()));
    const hasWindowsTwin = ['.exe', '.cmd', '.bat'].some((ending) =>
      relLower.has(`${lower}${ending}`),
    );
    if (!hasWindowsTwin) {
      const expectedTwin = lower === 'gradlew' ? `${script}.bat` : `${script}.cmd`;
      const wrapperPath = cwd === '.' ? script : `${cwd}/${script}`;
      const twinPath = cwd === '.' ? expectedTwin : `${cwd}/${expectedTwin}`;
      notes.push(
        `Tracked wrapper "${wrapperPath}" has no Windows twin ("${twinPath}"); verification on Windows stops with tool_missing until it is committed.`,
      );
    }
  }

  return [...new Set(notes)];
}
