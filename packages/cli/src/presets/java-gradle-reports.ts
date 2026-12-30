// Static inspection of Gradle `Test` task JUnit XML report locations (`docs/technologies/java.md`).
// Build scripts are read as text and never evaluated: when two active test tasks share one XML
// folder (such as `:test` and `:testNG` both writing to `build/test-results/test`), setup splits
// them into separate commands (`check -x <task>` and `<task>`) or refuses when splitting cannot
// isolate them cleanly or XML reports are disabled.
import { posix } from 'node:path';
import { inspectGradleSettings, tokenizeGradle } from './java-gradle-settings.ts';
import { filteredTestsNotRun, type NotRun, type PresetProject } from './types.ts';

const buildFilePattern = /^(?:(.*)\/)?build\.gradle(?:\.kts)?$/u;
const isModuleFolder = (folder: string) => !/(?:^|\/)src(?:\/|$)/u.test(folder);
const SAFE_TASK_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
const MAX_SPLIT_TASKS = 31;
const TEST_FILTER_BLOCKS: readonly RegExp[] = [
  /\b(?:tasks\.)?withType\s*(?:<\s*Test\s*>(?:\s*\(\s*\))?|\(\s*Test(?:::class(?:\.java)?)?\s*\))(?:\s*\.\s*(?:configureEach|all))?\s*\{/gu,
  /(?:^|[\n;{])\s*(?:tasks\.)?test(?:\s*\.\s*configure)?\s*\{/gu,
  /\b(?:tasks\.)?(?:named|getByName)\s*(?:<\s*Test\s*>)?\s*\(\s*["']test["'](?:\s*,\s*Test(?:::class(?:\.java)?)?)?\s*\)(?:\s*\.\s*configure)?\s*\{/gu,
];

type XmlLocation =
  | { readonly kind: 'default' }
  | { readonly kind: 'folder'; readonly folder: string }
  | { readonly kind: 'task-ref'; readonly task: string }
  | { readonly kind: 'with-type-raw'; readonly raw: string }
  | { readonly kind: 'unresolved'; readonly raw: string };

interface TaskReportConfig {
  readonly name: string;
  readonly file: string;
  location: XmlLocation;
  disabled: boolean | 'dynamic' | undefined;
  dependsOnTest: boolean;
  unsplittable: boolean;
}

export interface GradleSplitTask {
  readonly module: string;
  readonly taskName: string;
  readonly taskPath: string;
  readonly reportFolder: string;
  readonly file: string;
}

interface TagFilter {
  readonly file: string;
  /** A withType block applies to every Test task. */
  readonly task: string | null;
  readonly tag: string | null;
  readonly exclude: boolean;
}

interface ClassFilter {
  readonly task: string | null;
  readonly exclude: boolean;
  readonly pattern: string | null;
}

type TagOmission = TagFilter & { readonly alternatives: readonly ClassFilter[][] };
export type ExcludedTag = Pick<TagOmission, 'file' | 'tag' | 'alternatives'> & {
  readonly folder: string;
};

export type GradleReportAnalysis =
  | {
      readonly kind: 'ok';
      readonly splits: readonly GradleSplitTask[];
      readonly excludedTags: readonly ExcludedTag[];
    }
  | { readonly kind: 'refusal'; readonly reason: string };

/** Strips Groovy/Kotlin line and block comments while preserving string literals. */
function stripGradleComments(source: string): string {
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
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (source[i + 1] === quote && source[i + 2] === quote) {
        out += source.slice(i, i + 3);
        i += 3;
        while (
          i < source.length &&
          !(source[i] === quote && source[i + 1] === quote && source[i + 2] === quote)
        ) {
          if (quote === '"' && source[i] === '\\' && i + 1 < source.length) {
            out += source.slice(i, i + 2);
            i += 2;
            continue;
          }
          out += source[i]!;
          i += 1;
        }
        if (i < source.length) {
          out += source.slice(i, i + 3);
          i += 3;
        }
        continue;
      }
      out += quote;
      i += 1;
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += source[i]!;
        i += 1;
      }
      if (source[i] === quote) {
        out += quote;
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Reads a balanced `{ ... }` or `( ... )` body starting at `openIndex`. */
function readBalanced(
  text: string,
  openIndex: number,
  open: '{' | '(',
  close: '}' | ')',
): { readonly body: string; readonly end: number } | null {
  if (text[openIndex] !== open) return null;
  let depth = 1;
  let i = openIndex + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (text[i + 1] === quote && text[i + 2] === quote) {
        i += 3;
        while (
          i < text.length &&
          !(text[i] === quote && text[i + 1] === quote && text[i + 2] === quote)
        ) {
          i += quote === '"' && text[i] === '\\' ? 2 : 1;
        }
        i += 3;
        continue;
      }
      i += 1;
      while (i < text.length && text[i] !== quote && text[i] !== '\n') {
        i += text[i] === '\\' ? 2 : 1;
      }
      if (text[i] === quote) i += 1;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) depth -= 1;
    i += 1;
  }
  if (depth !== 0) return null;
  return { body: text.slice(openIndex + 1, i - 1), end: i };
}

/** Extracts all top-level or nested brace bodies matching `header` (ending at `{`). */
function findBlocks(
  text: string,
  header: RegExp,
): readonly {
  readonly match: RegExpExecArray;
  readonly body: string;
  readonly start: number;
  readonly end: number;
}[] {
  const results: {
    readonly match: RegExpExecArray;
    readonly body: string;
    readonly start: number;
    readonly end: number;
  }[] = [];
  for (const match of text.matchAll(header)) {
    const braceIndex = match.index! + match[0].length - 1;
    const balanced = readBalanced(text, braceIndex, '{', '}');
    if (!balanced) continue;
    results.push({ match, body: balanced.body, start: match.index!, end: balanced.end });
  }
  return results;
}

/** Replaces the bodies of named sub-blocks (such as `html { ... }`) with whitespace. */
function maskSubBlocks(text: string, blockName: RegExp): string {
  const ranges: [number, number][] = [];
  for (const block of findBlocks(text, blockName)) ranges.push([block.start, block.end]);
  if (ranges.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    out += text.slice(cursor, start) + ' ';
    cursor = end;
  }
  return out + text.slice(cursor);
}

/** Reads an assignment RHS (`= expr` or `.set(expr)`) starting right after the property name. */
function readAssignedExpr(text: string, afterProperty: number): string | null {
  let i = afterProperty;
  while (i < text.length && /[ \t]/u.test(text[i]!)) i += 1;
  const setFromHere = /^\s*\.\s*set\s*\(/u.exec(text.slice(i));
  if (setFromHere) {
    const balanced = readBalanced(text, i + setFromHere[0].length - 1, '(', ')');
    return balanced ? balanced.body.trim() : null;
  }
  if (text[i] !== '=') return null;
  if (text[i + 1] === '=') return null;
  i += 1;
  while (i < text.length && /[ \t]/u.test(text[i]!)) i += 1;
  const start = i;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote && text[i] !== '\n') {
        i += text[i] === '\\' ? 2 : 1;
      }
      if (text[i] === quote) i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    } else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      (ch === '\n' || ch === ';' || ch === '}')
    ) {
      break;
    }
    i += 1;
  }
  const raw = text.slice(start, i).trim();
  return raw.length > 0 ? raw : null;
}

const SAFE_FOLDER_SEGMENT = /^[A-Za-z0-9_.-]+$/u;

/**
 * Evaluates a static `junitXml.outputLocation` / `destination` expression into a single
 * subfolder under `build/test-results/<folder>`, a reference to another task's XML location,
 * or `'unresolved'` when dynamic or outside `build/test-results/<folder>`.
 */
function parseXmlLocation(rawExpr: string, taskName: string | null): XmlLocation {
  const expr = rawExpr.trim();
  const resolveRelative = (rawPath: string): XmlLocation => {
    const cleaned = rawPath.trim().replaceAll('\\', '/').replace(/\/+$/u, '');
    if (taskName === null && /\$\{(?:it\.)?name\}|\$(?:it\.)?name\b/u.test(cleaned)) {
      return { kind: 'with-type-raw', raw: expr };
    }
    const withTaskName =
      taskName === null
        ? cleaned
        : cleaned.replace(/\$\{(?:it\.)?name\}|\$(?:it\.)?name\b/gu, taskName);
    const normalized = posix.normalize(withTaskName);
    const underResults = /^test-results\/([^/]+)$/u.exec(normalized);
    if (
      underResults &&
      underResults[1] !== '.' &&
      underResults[1] !== '..' &&
      !underResults[1]!.includes('$') &&
      SAFE_FOLDER_SEGMENT.test(underResults[1]!)
    ) {
      return { kind: 'folder', folder: underResults[1]! };
    }
    return { kind: 'unresolved', raw: expr };
  };

  // `layout.buildDirectory.dir("test-results/test")` / `layout.buildDirectory.get().dir("test-results/test")`
  const layoutDir =
    /^(?:project\.)?layout\.buildDirectory(?:\.get\s*\(\s*\))?\.dir\s*\(\s*(["'])([^"']+)\1\s*\)(?:\.get\s*\(\s*\))?(?:\.asFile)?$/u.exec(
      expr,
    );
  if (layoutDir) return resolveRelative(layoutDir[2]!);

  // `file("${buildDir}/test-results/test")` / `file("build/test-results/test")`
  const fileCall =
    /^(?:project\.)?(?:new\s+)?[fF]ile\s*\(\s*(["'])([^"']+)\1\s*\)$/u.exec(expr) ??
    /^(?:project\.)?file\s+(["'])([^"']+)\1$/u.exec(expr);
  if (fileCall) {
    const value = fileCall[2]!.trim().replaceAll('\\', '/');
    const stripped = value
      .replace(
        /^(?:\$\{(?:project\.)?(?:buildDir|layout\.buildDirectory)\}|\$(?:project\.)?buildDir)\//u,
        '',
      )
      .replace(/^(?:\$\{(?:project\.)?projectDir\}|\$(?:project\.)?projectDir)\/build\//u, '')
      .replace(/^\.?\/?build\//u, '');
    if (stripped !== value) return resolveRelative(stripped);
    return { kind: 'unresolved', raw: expr };
  }

  // `new File(buildDir, "test-results/test")` / `buildDir.resolve("test-results/test")`
  const twoArgFile =
    /^(?:new\s+)?File\s*\(\s*(?:(?:project\.)?buildDir|(?:project\.)?layout\.buildDirectory(?:\.get\s*\(\s*\))?\.asFile(?:\.get\s*\(\s*\))?)\s*,\s*(["'])([^"']+)\1\s*\)$/u.exec(
      expr,
    ) ?? /^(?:project\.)?buildDir\.resolve\s*\(\s*(["'])([^"']+)\1\s*\)$/u.exec(expr);
  if (twoArgFile) return resolveRelative(twoArgFile[2]!);

  // Reference to another `Test` task's XML output location (e.g. `test.reports.junitXml.outputLocation`).
  const taskRef =
    /^(?:tasks\.)?([A-Za-z_][A-Za-z0-9_]*)(?:\.get\s*\(\s*\))?\.reports\.(?:junitXml|xml)\.(?:outputLocation|destination)$/u.exec(
      expr,
    ) ??
    /^tasks\.named(?:<\s*Test\s*>)?\s*\(\s*["']([A-Za-z_][A-Za-z0-9_.-]*)["']\s*\)\.flatMap\s*\{\s*it\.reports\.(?:junitXml|xml)\.(?:outputLocation|destination)\s*\}$/u.exec(
      expr,
    );
  if (taskRef) return { kind: 'task-ref', task: taskRef[1]! };

  return { kind: 'unresolved', raw: expr };
}

/** Parses `junitXml` / `xml` settings inside a `Test` task configuration block. */
function applyTaskBlockSettings(
  body: string,
  target: {
    location: XmlLocation;
    disabled: boolean | 'dynamic' | undefined;
    dependsOnTest: boolean;
  },
  taskName: string | null,
): void {
  const applyXmlBody = (xmlBody: string) => {
    for (const match of xmlBody.matchAll(/\b(?:required|enabled)\b/gu)) {
      const prev = xmlBody[match.index! - 1];
      if (prev === '.') continue;
      const expr = readAssignedExpr(xmlBody, match.index! + match[0].length);
      if (expr === null) continue;
      if (expr === 'false') target.disabled = true;
      else if (expr === 'true') target.disabled = false;
      else target.disabled = 'dynamic';
    }
    for (const match of xmlBody.matchAll(/\b(?:outputLocation|destination)\b/gu)) {
      const prev = xmlBody[match.index! - 1];
      if (prev === '.') continue;
      const expr = readAssignedExpr(xmlBody, match.index! + match[0].length);
      if (expr === null) continue;
      target.location = parseXmlLocation(expr, taskName);
    }
  };

  const applyDotted = (scope: string) => {
    for (const match of scope.matchAll(
      /\b(?:junitXml|xml)\s*\.\s*(required|enabled|outputLocation|destination)\b/gu,
    )) {
      const prop = match[1]!;
      const expr = readAssignedExpr(scope, match.index! + match[0].length);
      if (expr === null) continue;
      if (prop === 'required' || prop === 'enabled') {
        if (expr === 'false') target.disabled = true;
        else if (expr === 'true') target.disabled = false;
        else target.disabled = 'dynamic';
      } else {
        target.location = parseXmlLocation(expr, taskName);
      }
    }
  };

  // Mask out `html { ... }` and `testLogging { ... }` so unrelated blocks never affect `junitXml`.
  const cleaned = maskSubBlocks(
    body,
    /\b(?:(?:reports\s*\.\s*)?html|testLogging)\s*(?:\.\s*apply\s*)?\{/gu,
  );
  const xmlBlockPattern = /\b(?:reports\s*\.\s*)?(?:junitXml|xml)\s*(?:\.\s*apply\s*)?\{/gu;
  for (const xmlBlock of findBlocks(cleaned, xmlBlockPattern)) {
    applyXmlBody(xmlBlock.body);
  }
  applyDotted(maskSubBlocks(cleaned, xmlBlockPattern));
}

/**
 * Reads the argument span of a Groovy/Kotlin `dependsOn` or `finalizedBy` call, supporting
 * multi-line parenthesized arguments (`dependsOn(\n 'testNG'\n)`) and comma-continued lines.
 */
function readCallArgs(text: string, afterKeyword: number): string {
  let i = afterKeyword;
  while (i < text.length && /[ \t]/u.test(text[i]!)) i += 1;
  if (text[i] === '(') {
    const balanced = readBalanced(text, i, '(', ')');
    return balanced ? `(${balanced.body})` : text.slice(i);
  }
  const start = i;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < text.length && text[i] !== quote && text[i] !== '\n') {
        i += text[i] === '\\' ? 2 : 1;
      }
      if (text[i] === quote) i += 1;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      if (parenDepth === 0) break;
      parenDepth -= 1;
    } else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') {
      if (bracketDepth === 0) break;
      bracketDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === ';' || ch === '{' || ch === '}') break;
      if (ch === '\n') {
        const before = text.slice(start, i).trimEnd();
        if (!before.endsWith(',')) break;
      }
    }
    i += 1;
  }
  return text.slice(start, i);
}

/** True when `scope` declares `dependsOn` or `finalizedBy` referencing any task in `targets`. */
function bodyTriggersTask(body: string, targets: ReadonlySet<string>): boolean {
  for (const match of body.matchAll(/\b(?:dependsOn|finalizedBy)\b/gu)) {
    const rhs = readCallArgs(body, match.index! + match[0].length);
    for (const name of targets) {
      const escaped = name.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
      const ref = new RegExp(
        `(?:["'](?::?${escaped})["']|\\btasks\\.${escaped}\\b|\\btasks\\.named(?:<[^>]*>)?\\s*\\(\\s*["']${escaped}["']\\s*\\)|(?:^|[\\s(,=+\\[])${escaped}(?=[\\s),\\]]|$))`,
        'u',
      );
      if (ref.test(rhs)) return true;
    }
  }
  return false;
}

/** Collects extra `Test` task names that `check` or `test` triggers in `text`. */
function tasksWiredToCheck(text: string, candidateTasks: ReadonlySet<string>): ReadonlySet<string> {
  const wired = new Set<string>();
  if (candidateTasks.size === 0) return wired;

  const checkRefs = (rhs: string) => {
    if (
      /\b(?:tasks\.)?withType\s*(?:<\s*Test\s*>(?:\s*\(\s*\))?|\(\s*Test(?:::class(?:\.java)?)?\s*\))/u.test(
        rhs,
      )
    ) {
      for (const name of candidateTasks) wired.add(name);
      return;
    }
    for (const name of candidateTasks) {
      const escaped = name.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
      const ref = new RegExp(
        `(?:["'](?::?${escaped})["']|\\btasks\\.${escaped}\\b|\\btasks\\.named(?:<[^>]*>)?\\s*\\(\\s*["']${escaped}["']\\s*\\)|(?:^|[\\s(,=+\\[])${escaped}(?=[\\s),\\]]|$))`,
        'u',
      );
      if (ref.test(rhs)) wired.add(name);
    }
  };

  for (const match of text.matchAll(
    /\b(?:check|tasks\.check|tasks\.named(?:<[^>]*>)?\s*\(\s*["']check["']\s*\)|test|tasks\.test|tasks\.named(?:<[^>]*>)?\s*\(\s*["']test["']\s*\))\s*\.\s*(?:dependsOn|finalizedBy)\b/gu,
  )) {
    checkRefs(readCallArgs(text, match.index! + match[0].length));
  }
  for (const block of findBlocks(
    text,
    /\b(?:tasks\.)?(?:check|test|named(?:<[^>]*>)?\s*\(\s*["'](?:check|test)["'](?:\s*,\s*Test(?:::class(?:\.java)?)?)?\s*\)|getByName(?:<[^>]*>)?\s*\(\s*["'](?:check|test)["']\s*\))(?:\s*\.\s*configure)?\s*\{/gu,
  )) {
    for (const match of block.body.matchAll(/\b(?:dependsOn|finalizedBy)\b/gu)) {
      checkRefs(readCallArgs(block.body, match.index! + match[0].length));
    }
  }
  return wired;
}

/** Resolves `apply from:` scripts relative to `ownerFolder` within tracked repository files. */
function appliedGradleScripts(
  project: PresetProject,
  ownerFolder: string,
  ownerText: string,
): readonly { readonly file: string; readonly text: string }[] {
  const results: { readonly file: string; readonly text: string }[] = [];
  const seen = new Set<string>();
  const queue: { readonly folder: string; readonly text: string }[] = [
    { folder: ownerFolder, text: ownerText },
  ];
  const applyCall = /\bapply\s*(?:\(\s*from\s*[:=]\s*([^),\n]+)|\s+from\s*:\s*([^\n;,]+))/gu;
  while (queue.length > 0 && seen.size < 16) {
    const current = queue.shift()!;
    for (const match of current.text.matchAll(applyCall)) {
      const expr = (match[1] ?? match[2] ?? '').trim();
      const fileCall = /^(?:(rootProject|project)\.)?file\s*\(\s*["']([^"']+)["']\s*\)$/u.exec(
        expr,
      );
      const quoted = fileCall?.[2] ?? /^["']([^"']+)["']$/u.exec(expr)?.[1] ?? null;
      if (quoted === null) continue;
      let rel = quoted.trim();
      let baseFolder = fileCall?.[1] === 'rootProject' ? '.' : current.folder;
      const rootVar =
        /^(?:\$rootDir|\$\{rootDir\}|\$project\.rootDir|\$\{project\.rootDir\}|\$rootProject\.rootDir|\$\{rootProject\.rootDir\})\/(.+)$/u.exec(
          rel,
        );
      if (rootVar) {
        rel = rootVar[1]!;
        baseFolder = '.';
      } else if (rel.includes('$')) {
        continue;
      }
      const candidate = posix.normalize(posix.join(baseFolder, rel));
      const resolved = project.paths.includes(candidate)
        ? candidate
        : project.paths.includes(posix.normalize(rel))
          ? posix.normalize(rel)
          : null;
      if (resolved === null || seen.has(resolved)) continue;
      seen.add(resolved);
      const raw = project.read(resolved);
      if (raw === null) continue;
      const stripped = stripGradleComments(raw);
      results.push({ file: resolved, text: stripped });
      queue.push({ folder: posix.dirname(resolved), text: stripped });
    }
  }
  return results;
}

function tagFilters(
  body: string,
  file: string,
  task: string | null,
  classes: ClassFilter[],
): TagFilter[] {
  if (!/include|exclude/u.test(body)) return [];
  const filters: TagFilter[] = [];
  const tokens = tokenizeGradle(body);
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'ident' || !/^(?:exclude|include)(?:Tags)?$/u.test(token.value)) continue;
    let next = index + 1;
    const call = tokens[next]?.value === '(';
    if (call) next++;
    else if (tokens[next]?.kind !== 'string') continue;
    for (; next < tokens.length; next += 2) {
      const arg = tokens[next]!;
      if (arg.value === ')') break;
      const after = tokens[next + 1]?.value;
      const literal =
        arg.kind === 'string' &&
        !arg.dynamic &&
        !/[!&|()]/u.test(arg.value) &&
        (!call || after === ',' || after === ')');
      if (!token.value.endsWith('Tags')) {
        classes.push({
          task,
          exclude: token.value === 'exclude',
          pattern: literal ? arg.value : null,
        });
      } else
        filters.push({
          file,
          task,
          tag: literal ? arg.value : null,
          exclude: token.value === 'excludeTags',
        });
      if (after !== ',') break;
    }
  }
  return filters;
}

/** Extracts `Test` task declarations and `junitXml` configurations from one module's scripts. */
function inspectModuleBuild(
  scripts: readonly {
    readonly file: string;
    readonly text: string;
    readonly shared?: boolean;
  }[],
  hasUnitTests: boolean,
): {
  readonly tasks: ReadonlyMap<string, TaskReportConfig>;
  readonly wiredExtraTasks: ReadonlySet<string>;
  readonly excludedTags: readonly TagOmission[];
} {
  const tasks = new Map<string, TaskReportConfig>();
  const filters: TagFilter[] = [];
  const classes: ClassFilter[] = [];
  const ensure = (name: string, file: string, unsplittable: boolean): TaskReportConfig => {
    const existing = tasks.get(name);
    if (existing) {
      if (unsplittable) existing.unsplittable = true;
      return existing;
    }
    const created: TaskReportConfig = {
      name,
      file,
      location: { kind: 'default' },
      disabled: undefined,
      dependsOnTest: false,
      unsplittable,
    };
    tasks.set(name, created);
    return created;
  };

  const withTypeConfig = {
    location: { kind: 'default' } as XmlLocation,
    disabled: undefined as boolean | 'dynamic' | undefined,
    dependsOnTest: false,
    file: scripts[0]?.file ?? 'build.gradle',
  };

  for (const { file, text, shared = false } of scripts) {
    // Identify `subprojects { ... }` and `allprojects { ... }` ranges so declarations inside them
    // are flagged unsplittable (a single split task path would not match every subproject cleanly).
    const sharedRanges = findBlocks(text, /\b(?:subprojects|allprojects)\s*\{/gu).map(
      ({ start, end }) => [start, end] as const,
    );
    const inShared = (pos: number) =>
      shared || sharedRanges.some(([start, end]) => pos >= start && pos < end);

    // 1. `tasks.withType(Test)` / `tasks.withType<Test>().configureEach` (also inside `tasks { ... }`).
    for (const block of findBlocks(text, TEST_FILTER_BLOCKS[0]!)) {
      withTypeConfig.file = file;
      filters.push(...tagFilters(block.body, file, null, classes));
      applyTaskBlockSettings(block.body, withTypeConfig, null);
    }

    // 2. Declared `Test` tasks (Groovy + Kotlin DSL, with or without `tasks.` inside `tasks { }`).
    const taskDecls: readonly RegExp[] = [
      /\b(?:tasks\.)?(?:register|create|maybeCreate)\s*\(\s*["']([^"']+)["']\s*,\s*Test(?:::class(?:\.java)?)?\s*\)(?:\s*\.\s*configure)?\s*\{/gu,
      /\b(?:tasks\.)?(?:register|create|maybeCreate)\s*<\s*Test\s*>\s*\(\s*["']([^"']+)["']\s*\)(?:\s*\.\s*configure)?\s*\{/gu,
      /\bval\s+([A-Za-z_][A-Za-z0-9_]*)\s+by\s+(?:tasks\.)?(?:registering|creating)\s*\(\s*Test(?:::class(?:\.java)?)?\s*\)\s*\{/gu,
      /\btask\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*type\s*:\s*Test\s*\)\s*\{/gu,
      /\btask\s*\(\s*["']([^"']+)["']\s*,\s*type\s*:\s*Test\s*\)\s*\{/gu,
    ];
    for (const pattern of taskDecls) {
      for (const block of findBlocks(text, pattern)) {
        const name = block.match[1]!;
        const entry = ensure(name, file, inShared(block.start));
        filters.push(...tagFilters(block.body, file, name, classes));
        applyTaskBlockSettings(block.body, entry, name);
      }
    }
    // Also detect body-less declarations (`val testNG = tasks.register<Test>("testNG")`) configured later.
    for (const barePattern of [
      /\b(?:tasks\.)?(?:register|create|maybeCreate)\s*\(\s*["']([^"']+)["']\s*,\s*Test(?:::class(?:\.java)?)?\s*\)(?!\s*(?:\.\s*configure\s*)?\{)/gu,
      /\b(?:tasks\.)?(?:register|create|maybeCreate)\s*<\s*Test\s*>\s*\(\s*["']([^"']+)["']\s*\)(?!\s*(?:\.\s*configure\s*)?\{)/gu,
    ]) {
      for (const match of text.matchAll(barePattern)) {
        ensure(match[1]!, file, inShared(match.index!));
      }
    }

    // 3. Built-in `test` configuration blocks.
    for (const pattern of TEST_FILTER_BLOCKS.slice(1)) {
      for (const block of findBlocks(text, pattern)) {
        const entry = ensure('test', file, false);
        filters.push(...tagFilters(block.body, file, 'test', classes));
        applyTaskBlockSettings(block.body, entry, 'test');
      }
    }
  }

  if (hasUnitTests && !tasks.has('test')) {
    ensure('test', scripts[0]?.file ?? 'build.gradle', false);
  }

  // 4. Second pass: follow-up configuration blocks and external `dependsOn`/`finalizedBy` for known tasks.
  const extraNames = new Set([...tasks.keys()].filter((name) => name !== 'test'));
  const allNames = new Set(tasks.keys());
  const wiredExtraTasks = new Set<string>();

  for (const { text, file } of scripts) {
    for (const name of tasksWiredToCheck(text, extraNames)) wiredExtraTasks.add(name);
    for (const [name, entry] of tasks) {
      const escaped = name.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');
      const otherTasks = new Set([...allNames].filter((other) => other !== name));
      // Follow-up named/configure blocks on this task.
      for (const block of findBlocks(
        text,
        new RegExp(
          `(?:\\b(?:tasks\\.)?(?:named|getByName)\\s*(?:<\\s*Test\\s*>)?\\s*\\(\\s*["']${escaped}["'](?:\\s*,\\s*Test(?:::class(?:\\.java)?)?)?\\s*\\)(?:\\s*\\.\\s*configure)?|\\b(?:tasks\\.)?${escaped}\\s*\\.\\s*configure)\\s*\\{`,
          'gu',
        ),
      )) {
        filters.push(...tagFilters(block.body, file, name, classes));
        applyTaskBlockSettings(block.body, entry, name);
        if (bodyTriggersTask(block.body, otherTasks)) entry.dependsOnTest = true;
      }
      // Top-level `task.reports { ... }` and `task.reports.junitXml { ... }`.
      for (const block of findBlocks(
        text,
        new RegExp(`\\b(?:tasks\\.)?${escaped}\\s*\\.\\s*reports\\s*\\{`, 'gu'),
      )) {
        applyTaskBlockSettings(`reports {${block.body}}`, entry, name);
      }
      for (const block of findBlocks(
        text,
        new RegExp(
          `\\b(?:tasks\\.)?${escaped}\\s*\\.\\s*reports\\s*\\.\\s*(?:junitXml|xml)\\s*(?:\\.\\s*apply\\s*)?\\{`,
          'gu',
        ),
      )) {
        applyTaskBlockSettings(`reports.junitXml {${block.body}}`, entry, name);
      }
      // Check task's own declaration body for `dependsOn`/`finalizedBy` referencing another Test task.
      for (const declPattern of [
        new RegExp(
          `\\b(?:tasks\\.)?(?:register|create|maybeCreate)\\s*\\(\\s*["']${escaped}["']\\s*,\\s*Test(?:::class(?:\\.java)?)?\\s*\\)(?:\\s*\\.\\s*configure)?\\s*\\{`,
          'gu',
        ),
        new RegExp(
          `\\b(?:tasks\\.)?(?:register|create|maybeCreate)\\s*<\\s*Test\\s*>\\s*\\(\\s*["']${escaped}["']\\s*\\)(?:\\s*\\.\\s*configure)?\\s*\\{`,
          'gu',
        ),
        new RegExp(
          `\\bval\\s+${escaped}\\s+by\\s+(?:tasks\\.)?(?:registering|creating)\\s*\\(\\s*Test(?:::class(?:\\.java)?)?\\s*\\)\\s*\\{`,
          'gu',
        ),
        new RegExp(`\\btask\\s+${escaped}\\s*\\(\\s*type\\s*:\\s*Test\\s*\\)\\s*\\{`, 'gu'),
      ]) {
        for (const block of findBlocks(text, declPattern)) {
          if (bodyTriggersTask(block.body, otherTasks)) entry.dependsOnTest = true;
        }
      }
      // Top-level dotted calls like `testNG.dependsOn(\n test\n)` or `testNG.reports.junitXml.required = false`.
      for (const match of text.matchAll(
        new RegExp(`\\b(?:tasks\\.)?${escaped}\\s*\\.\\s*(?:dependsOn|finalizedBy)\\b`, 'gu'),
      )) {
        const rhs = readCallArgs(text, match.index! + match[0].length);
        if (bodyTriggersTask(`dependsOn ${rhs}`, otherTasks)) entry.dependsOnTest = true;
      }
      for (const match of text.matchAll(
        new RegExp(
          `\\b(?:tasks\\.)?${escaped}\\s*\\.\\s*reports\\s*\\.\\s*(?:junitXml|xml)\\s*\\.\\s*(required|enabled|outputLocation|destination)\\b`,
          'gu',
        ),
      )) {
        const prop = match[1]!;
        const expr = readAssignedExpr(text, match.index! + match[0].length);
        if (expr === null) continue;
        if (prop === 'required' || prop === 'enabled') {
          if (expr === 'false') entry.disabled = true;
          else if (expr === 'true') entry.disabled = false;
          else entry.disabled = 'dynamic';
        } else {
          entry.location = parseXmlLocation(expr, name);
        }
      }
    }
  }

  // Apply `tasks.withType(Test)` defaults/overrides where a task did not override them.
  if (withTypeConfig.disabled !== undefined || withTypeConfig.location.kind !== 'default') {
    for (const entry of tasks.values()) {
      if (withTypeConfig.disabled !== undefined && entry.disabled === undefined) {
        entry.disabled = withTypeConfig.disabled;
      }
      if (withTypeConfig.location.kind !== 'default' && entry.location.kind === 'default') {
        entry.location =
          withTypeConfig.location.kind === 'with-type-raw'
            ? parseXmlLocation(withTypeConfig.location.raw, entry.name)
            : withTypeConfig.location;
      }
    }
  }

  const excludedBy = (task: string, tag: string) =>
    filters.some(
      (rule) => rule.exclude && rule.tag === tag && (rule.task === null || rule.task === task),
    );
  const excludedTags = filters
    .filter(({ task, exclude }) => exclude && (task === null || task === 'test'))
    .map((rule) => ({
      ...rule,
      alternatives: filters.flatMap(({ task, tag, exclude }) =>
        !exclude &&
        task &&
        tag &&
        tag === rule.tag &&
        wiredExtraTasks.has(task) &&
        !excludedBy(task, tag)
          ? [classes.filter((filter) => filter.task === null || filter.task === task)]
          : [],
      ),
    }));
  return { tasks, wiredExtraTasks, excludedTags };
}

/**
 * Inspects Gradle build scripts for JUnit XML report collisions, disabled XML reports, or
 * non-standard XML locations across active `Test` tasks. Returns split tasks (`check -x <task>`
 * plus standalone `<task>`) when safe, or a refusal when setup cannot collect all reports cleanly.
 */
export function analyzeGradleReports(
  project: PresetProject,
  setupLine: string,
  unitModules: ReadonlySet<string>,
  excludedModules: readonly string[] = [],
): GradleReportAnalysis {
  const settings = inspectGradleSettings(project);
  const settingsText = settings ? stripGradleComments(project.read(settings.file) ?? '') : '';
  const hasProjectDirRemap = /\.projectDir\s*=/u.test(settingsText);
  const excludedSet = new Set(excludedModules.map((entry) => entry.replace(/^!/u, '')));
  const isExcluded = (folder: string) =>
    [...excludedSet].some((ex) => folder === ex || folder.startsWith(`${ex}/`));

  const buildByFolder = new Map<string, string>();
  for (const path of project.paths) {
    const match = buildFilePattern.exec(path);
    if (!match) continue;
    const folder = match[1] ?? '.';
    if (!isModuleFolder(folder) || isExcluded(folder)) continue;
    buildByFolder.set(folder, path);
  }
  if (buildByFolder.size === 0) return { kind: 'ok', splits: [], excludedTags: [] };

  // Extract root `subprojects { ... }` and `allprojects { ... }` blocks so subproject-wide
  // `junitXml` settings or colliding tasks reach every active submodule.
  const rootBuildFile = buildByFolder.get('.');
  const rootRaw = rootBuildFile ? project.read(rootBuildFile) : null;
  const rootStripped = rootRaw !== null ? stripGradleComments(rootRaw) : null;
  const rootApplied =
    rootBuildFile && rootStripped !== null
      ? [
          { file: rootBuildFile, text: rootStripped },
          ...appliedGradleScripts(project, '.', rootStripped),
        ]
      : [];
  const subprojectSharedScripts: {
    readonly file: string;
    readonly text: string;
    readonly shared: true;
  }[] = [];
  for (const { file, text } of rootApplied) {
    for (const block of findBlocks(text, /\b(?:subprojects|allprojects)\s*\{/gu)) {
      subprojectSharedScripts.push({ file, text: block.body, shared: true });
    }
  }

  const candidateFolders = new Set<string>(buildByFolder.keys());
  if (subprojectSharedScripts.length > 0) {
    for (const mod of unitModules) {
      if (mod !== '.' && !isExcluded(mod)) candidateFolders.add(mod);
    }
  }
  const sortedFolders = [...candidateFolders].sort((a, b) => a.localeCompare(b));
  const hasSubmodules = sortedFolders.some((folder) => folder !== '.');
  const splits: GradleSplitTask[] = [];
  const excludedTags: ExcludedTag[] = [];
  const allBuildTaskNames = new Map<string, number>();

  const analyzedModules: {
    readonly folder: string;
    readonly file: string;
    readonly tasks: ReadonlyMap<string, TaskReportConfig>;
    readonly wiredExtraTasks: ReadonlySet<string>;
  }[] = [];

  for (const folder of sortedFolders) {
    const ownFile = buildByFolder.get(folder);
    const scripts: { readonly file: string; readonly text: string; readonly shared?: boolean }[] =
      [];
    if (ownFile !== undefined) {
      const raw = project.read(ownFile);
      if (raw !== null) {
        const stripped = stripGradleComments(raw);
        // Root `subprojects { ... }` applies to submodules, not root `.` itself.
        const ownText = folder === '.' ? maskSubBlocks(stripped, /\bsubprojects\s*\{/gu) : stripped;
        scripts.push({ file: ownFile, text: ownText });
        for (const applied of appliedGradleScripts(project, folder, stripped)) {
          scripts.push({
            file: applied.file,
            text:
              folder === '.' ? maskSubBlocks(applied.text, /\bsubprojects\s*\{/gu) : applied.text,
          });
        }
      }
    }
    if (folder !== '.') scripts.push(...subprojectSharedScripts);
    if (scripts.length === 0) continue;
    const inspected = inspectModuleBuild(scripts, unitModules.has(folder));
    for (const filter of inspected.excludedTags) excludedTags.push({ ...filter, folder });
    analyzedModules.push({
      folder,
      file: ownFile ?? rootBuildFile ?? 'build.gradle',
      ...inspected,
    });
    for (const name of inspected.tasks.keys()) {
      allBuildTaskNames.set(name, (allBuildTaskNames.get(name) ?? 0) + 1);
    }
  }

  const resolveFolder = (
    task: TaskReportConfig,
    tasks: ReadonlyMap<string, TaskReportConfig>,
    depth = 0,
  ):
    | { readonly ok: true; readonly folder: string }
    | { readonly ok: false; readonly raw: string } => {
    if (task.location.kind === 'default') return { ok: true, folder: task.name };
    if (task.location.kind === 'folder') return { ok: true, folder: task.location.folder };
    if (task.location.kind === 'unresolved' || task.location.kind === 'with-type-raw')
      return { ok: false, raw: task.location.raw };
    if (depth > 4) return { ok: false, raw: task.location.task };
    const target = tasks.get(task.location.task);
    if (!target) return { ok: true, folder: task.location.task };
    return resolveFolder(target, tasks, depth + 1);
  };

  const refusalTail =
    ` Configure separate JUnit XML folders or run \`${setupLine}\` with explicit commands and --test-reports. ` +
    'For a folder below the repository root add --test-folder with its name.';

  for (const { folder, file, tasks, wiredExtraTasks } of analyzedModules) {
    const activeNames = [...(tasks.has('test') ? ['test'] : []), ...[...wiredExtraTasks].sort()];
    if (activeNames.length === 0) continue;

    // 1. Refuse disabled or dynamic `junitXml` on any active Test task.
    for (const name of activeNames) {
      const task = tasks.get(name)!;
      if (task.disabled === true) {
        return {
          kind: 'refusal',
          reason:
            `Gradle task "${name}" in "${task.file}" disables JUnit XML reports (junitXml.required = false), so Temrax cannot read its test results.` +
            refusalTail,
        };
      }
      if (task.disabled === 'dynamic') {
        return {
          kind: 'refusal',
          reason:
            `Gradle task "${name}" in "${task.file}" sets junitXml.required dynamically, so Temrax cannot verify that it writes XML reports.` +
            refusalTail,
        };
      }
    }

    // 2. Resolve each active task's JUnit XML folder and refuse unresolved or moved `:test`.
    const byFolder = new Map<string, TaskReportConfig[]>();
    for (const name of activeNames) {
      const task = tasks.get(name)!;
      const resolved = resolveFolder(task, tasks);
      if (!resolved.ok) {
        return {
          kind: 'refusal',
          reason:
            `Gradle task "${name}" in "${task.file}" sets junitXml.outputLocation to "${resolved.raw}", which Temrax cannot map to build/test-results/<task>.` +
            refusalTail,
        };
      }
      if (name === 'test' && resolved.folder !== 'test') {
        return {
          kind: 'refusal',
          reason:
            `Gradle task "test" in "${task.file}" writes JUnit XML reports to "build/test-results/${resolved.folder}" instead of "build/test-results/test".` +
            refusalTail,
        };
      }
      const group = byFolder.get(resolved.folder) ?? [];
      group.push(task);
      byFolder.set(resolved.folder, group);
    }

    // 3. Detect colliding tasks sharing one XML folder; split cleanly or refuse with that reason.
    for (const [reportFolder, group] of [...byFolder.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (group.length < 2) continue;
      // Keep `:test` (or the first task in alphabetical order if `:test` is not in the group)
      // in `check`, and split out every other colliding task into its own command.
      const keep = group.find((entry) => entry.name === 'test') ?? group[0]!;
      const toSplit = group.filter((entry) => entry !== keep);
      const taskList = group.map((entry) => `"${entry.name}"`).join(' and ');

      for (const task of toSplit) {
        const subprojectUnclear =
          folder !== '.' &&
          (settings === null ||
            settings.dynamic ||
            hasProjectDirRemap ||
            !settings.unconditionalDirs.has(folder));
        if (
          task.unsplittable ||
          task.dependsOnTest ||
          !SAFE_TASK_NAME.test(task.name) ||
          subprojectUnclear
        ) {
          return {
            kind: 'refusal',
            reason:
              `Gradle tasks ${taskList} in "${file}" both write JUnit XML reports to "build/test-results/${reportFolder}" and cannot be split safely into separate commands.` +
              refusalTail,
          };
        }
        const taskPath =
          folder === '.'
            ? hasSubmodules && (allBuildTaskNames.get(task.name) ?? 0) > 1
              ? `:${task.name}`
              : task.name
            : `:${folder.split('/').join(':')}:${task.name}`;
        splits.push({
          module: folder,
          taskName: task.name,
          taskPath,
          reportFolder,
          file: task.file,
        });
      }
    }
  }

  if (splits.length > MAX_SPLIT_TASKS) {
    return {
      kind: 'refusal',
      reason:
        `This Gradle project has ${splits.length} colliding test tasks sharing XML folders, exceeding the split command limit of ${MAX_SPLIT_TASKS}.` +
        refusalTail,
    };
  }

  return { kind: 'ok', splits, excludedTags };
}

/** Splits a block body into its top-level text (sub-blocks masked) and direct `filter { ... }` bodies. */
function splitDirectBlocks(body: string): {
  readonly topLevel: string;
  readonly filterBodies: readonly string[];
} {
  let topLevel = '';
  const filterBodies: string[] = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (body[i + 1] === quote && body[i + 2] === quote) {
        const start = i;
        i += 3;
        while (
          i < body.length &&
          !(body[i] === quote && body[i + 1] === quote && body[i + 2] === quote)
        ) {
          i += quote === '"' && body[i] === '\\' ? 2 : 1;
        }
        i = Math.min(body.length, i + 3);
        topLevel += body.slice(start, i);
        continue;
      }
      const start = i;
      i += 1;
      while (i < body.length && body[i] !== quote && body[i] !== '\n') {
        i += body[i] === '\\' ? 2 : 1;
      }
      if (body[i] === quote) i += 1;
      topLevel += body.slice(start, i);
      continue;
    }
    if (ch === '{') {
      const balanced = readBalanced(body, i, '{', '}');
      if (balanced) {
        if (/(?<!\.)\bfilter\s*$/u.test(topLevel)) filterBodies.push(balanced.body);
        else if (
          /(?:^|[\s;{(])(?:(?:this|it)\.)?(?:exclude|include)\s*$/u.test(topLevel) &&
          !/\b(?:val|var|def)\s+(?:exclude|include)\s*$/u.test(topLevel)
        ) {
          topLevel += '(__closure__)';
        }
        topLevel += ' ';
        i = balanced.end;
        continue;
      }
    }
    topLevel += ch;
    i += 1;
  }
  return { topLevel, filterBodies };
}

type FilterCallState = { any: boolean; plain: boolean; readonly values: Set<string> };

/** Records plain literal or dynamic arguments for named filter calls (`exclude`, `include`, etc.). */
function collectGradleFilterCalls(
  text: string,
  names: ReadonlySet<string>,
  byKind: Map<string, FilterCallState>,
): void {
  const tokens = tokenizeGradle(text);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident' || !names.has(tok.value)) continue;
    const prev = tokens[i - 1]?.value;
    if (prev === 'val' || prev === 'var' || prev === 'def') continue;
    if (prev === '.' && tokens[i - 2]?.value !== 'this' && tokens[i - 2]?.value !== 'it') continue;
    const next = tokens[i + 1];
    if (!next || next.value === '=' || next.value === ')' || next.value === ',') continue;
    let args: ReturnType<typeof tokenizeGradle>;
    if (next.value === '(') {
      const start = i + 2;
      let depth = 1;
      for (i += 2; i < tokens.length && depth > 0; i += 1) {
        depth += tokens[i]!.value === '(' ? 1 : tokens[i]!.value === ')' ? -1 : 0;
      }
      args = depth === 0 ? tokens.slice(start, i - 1) : [];
      if (args.length > 1 && args.at(-1)!.value === ',') args = args.slice(0, -1);
      i -= 1;
      if (depth === 0 && args.length === 0) continue;
    } else if (next.line === tok.line && next.value !== '}' && next.value !== ';') {
      const start = i + 1;
      while (
        i + 1 < tokens.length &&
        tokens[i + 1]!.value !== '}' &&
        tokens[i + 1]!.value !== ';' &&
        (tokens[i + 1]!.line === tokens[i]!.line || tokens[i]!.value === ',')
      ) {
        i += 1;
      }
      args = tokens.slice(start, i + 1);
    } else {
      continue;
    }
    const state = byKind.get(tok.value) ?? { any: false, plain: true, values: new Set<string>() };
    state.any = true;
    const isPlain =
      args.length > 0 &&
      args.length % 2 === 1 &&
      args.every((t, k) =>
        k % 2 ? t.value === ',' : t.kind === 'string' && !t.dynamic && t.value.length > 0,
      );
    if (isPlain) {
      for (let k = 0; k < args.length; k += 2) state.values.add(args[k]!.value);
    } else {
      state.plain = false;
    }
    byKind.set(tok.value, state);
  }
}

const DIRECT_TEST_FILTERS = new Set(['exclude', 'include']);
const NESTED_TEST_FILTERS = new Set(['excludeTestsMatching', 'includeTestsMatching']);

/**
 * Names each tracked Gradle script that filters `test` or `withType(Test)` through JUnit
 * `includeTags`, direct `exclude`/`include`, or `filter { excludeTestsMatching / includeTestsMatching }`.
 */
export function gradleTestFilters(project: PresetProject): readonly NotRun[] {
  const found: NotRun[] = [];
  for (const file of project.paths) {
    if (!/\.gradle(?:\.kts)?$/u.test(file) || /(?:^|\/)src\/[^/]*[tT]est[^/]*\//u.test(file))
      continue;
    const raw = project.read(file);
    if (
      !raw ||
      !/\b(?:includeTags|exclude|include|excludeTestsMatching|includeTestsMatching)\b/u.test(raw)
    )
      continue;
    const stripped = stripGradleComments(raw);
    const folder = posix.dirname(file);
    const bodies = TEST_FILTER_BLOCKS.flatMap((pattern) =>
      findBlocks(stripped, pattern).map(({ body }) => body),
    );
    if (bodies.length === 0) continue;

    // 1. JUnit includeTags (preserves exact V1.362 wording).
    const includes = bodies.flatMap((body) =>
      body.includes('includeTags')
        ? tagFilters(body, file, 'test', []).filter(({ exclude }) => !exclude)
        : [],
    );
    if (includes.length > 0) {
      const tags = [...new Set(includes.map(({ tag }) => tag))];
      const label = tags.every((tag): tag is string => tag !== null)
        ? `JUnit includeTags (${tags.map((tag) => JSON.stringify(tag)).join(', ')})`
        : 'JUnit includeTags filter';
      found.push(filteredTestsNotRun(folder, file, label));
    }

    // 2. Direct exclude/include on `test`/`withType(Test)` and pattern calls inside direct `filter { ... }`.
    const byKind = new Map<string, FilterCallState>();
    for (const body of bodies) {
      const { topLevel, filterBodies } = splitDirectBlocks(body);
      if (/\b(?:exclude|include)\b/u.test(topLevel)) {
        collectGradleFilterCalls(topLevel, DIRECT_TEST_FILTERS, byKind);
      }
      for (const filterBody of filterBodies) {
        const directFilter = splitDirectBlocks(filterBody).topLevel;
        if (/\b(?:exclude|include)TestsMatching\b/u.test(directFilter)) {
          collectGradleFilterCalls(directFilter, NESTED_TEST_FILTERS, byKind);
        }
      }
    }
    for (const [kind, state] of byKind) {
      if (!state.any) continue;
      const label =
        state.plain && state.values.size > 0
          ? `Gradle ${kind} (${[...state.values].map((v) => JSON.stringify(v)).join(', ')})`
          : `Gradle ${kind} filter`;
      found.push(filteredTestsNotRun(folder, file, label));
    }
  }
  return found;
}
