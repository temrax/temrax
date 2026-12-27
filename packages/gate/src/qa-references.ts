// Reference rule for QA plan validity (`docs/design/gate.md`): decides whether a judged file on
// either side of a pull request refers to any path moved on the protected branch, or falls back to
// the base-path rule whenever references cannot be trusted (computed loaders, unknown bare JS
// packages, tracked symlinks, or unreadable text).
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';

export interface ReferenceSide {
  /** Regular files readable on this side (at least the judged files). */
  readonly files: ReadonlyMap<string, string>;
  /** Tracked symlinks (mode 120000), folded with `foldPath`. */
  readonly links: ReadonlySet<string>;
  /** Package and dependency names declared across all tracked `package.json` files (lowercased). */
  readonly knownJsPackages: ReadonlySet<string>;
  /** Workspace package roots from tracked `package.json` files: lowercased `name` -> folded folders across snapshots. */
  readonly workspaceRoots: ReadonlyMap<string, ReadonlySet<string>>;
}

const JS_EXT = /\.(?:[cm]?[jt]sx?|vue|svelte)$/iu;
const PY_EXT = /\.pyi?$/iu;
const PY_TARGET_EXT = /\.(?:py|pyi|pyx|pxd|so|pyd|dll)$/iu;
// Languages whose files must be named explicitly; every other extension uses Point 4 (by place).
const NAMED_LANG_EXT =
  /\.(?:[cm]?[jt]sx?|vue|svelte|pyi?|rb|php|rs|c|h|cc|cpp|cxx|hh|hpp|hxx|ipp|tpp|inl)$/iu;
const FOLDER_AND_SELF_STEMS = new Set(['index', 'init', 'mod', 'package', 'main']);

const JS_SPECIFIER =
  /(?:\bfrom\s*|\b(?:import|require)\s*(?:\(\s*)?)(['"`])((?:(?!\1)[^\r\n])+)\1/gu;
const JS_DYNAMIC_OR_LOADER =
  /\b(?:import|require)\s*\((?!\s*(['"`])(?:(?!\1)[^\r\n])*\1\s*[),])|\bcreateRequire\b|\brequire\s*\.\s*context\b|\bimport\s*\.\s*meta\s*\.\s*glob\w*/u;
const PY_LOADER = /\b(?:importlib|__import__|runpy|pytest_plugins)\b/u;
const PY_STRING_OR_COMMENT =
  /(?:[rRuUbBfF]{0,2})(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*")|#[^\r\n]*/gu;
const PY_IDENT = /^[\p{L}\p{N}_]+$/u;
const PY_DOTTED = /^[\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*$/u;
const PY_IMPORT_ITEM = /^([\p{L}\p{N}_]+(?:\.[\p{L}\p{N}_]+)*)(?:\s+as\s+[\p{L}\p{N}_]+)?$/u;
const PY_FROM_ITEM = /^([\p{L}\p{N}_]+)(?:\s+as\s+[\p{L}\p{N}_]+)?$/u;
const QUOTED_NO_SPACE = /(['"`])((?:(?!\1)\S)+)\1/gu;

/** Case- and trailing-dot/space-folded POSIX path for QA reference matching. */
export function foldPath(path: string): string {
  return posix
    .normalize(path.replaceAll('\\', '/'))
    .replace(/^\.\//u, '')
    .split('/')
    .map((segment) => segment.replace(/[. ]+$/u, '').toLowerCase())
    .join('/');
}

function foldDir(path: string): string {
  const dir = posix.dirname(foldPath(path));
  return dir === '.' ? '' : dir;
}

function firstDotStem(base: string): string {
  const start = base.startsWith('.') ? 1 : 0;
  const dot = base.indexOf('.', start);
  return dot === -1 ? base : base.slice(0, dot);
}

function stemPath(path: string): string {
  const folded = foldPath(path);
  const dir = posix.dirname(folded);
  const stem = firstDotStem(posix.basename(folded));
  return dir === '.' ? stem : `${dir}/${stem}`;
}

function wordKey(token: string): string {
  return token.replace(/[_-]+/gu, '').toLowerCase();
}

function wordsOf(text: string): Set<string> {
  const words = new Set<string>();
  for (const [raw] of text.matchAll(/[\p{L}\p{N}_-]+/gu)) {
    const key = wordKey(raw);
    if (key) words.add(key);
  }
  return words;
}

function barePackageRoot(specifier: string): string {
  const lower = specifier.toLowerCase();
  if (lower.startsWith('@')) {
    const parts = lower.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : lower;
  }
  return lower.split('/')[0]!;
}

interface ExtractedReferences {
  readonly relativePaths: readonly string[];
  readonly indexOnlyDirs: readonly string[];
  readonly pyRelativeDirs: readonly string[];
  readonly importPathSuffixes: readonly string[];
  readonly importModuleSuffixes: readonly string[];
  readonly stringPathSuffixes: readonly string[];
  readonly stringModuleSuffixes: readonly string[];
  readonly workspaceDirs: readonly string[];
  readonly refWords: ReadonlySet<string>;
  readonly fallback: boolean;
}

interface ParsedPythonImport {
  readonly dots: number;
  readonly mod: string;
  readonly names: readonly string[];
  readonly wildcard: boolean;
}

function stripPythonStringsAndComments(text: string): string {
  return text.replace(PY_STRING_OR_COMMENT, (match) => match.replace(/[^\r\n]/gu, ' '));
}

function hasPythonLoader(text: string) {
  // Formatted strings may contain executable replacement fields. Keep those for the
  // conservative loader check, independently of the import statement parser.
  const code = text.replace(PY_STRING_OR_COMMENT, (match) =>
    /^[rR]?[fF][rR]?['"]/u.test(match) && match.replaceAll('{{', '').includes('{') ? match : ' ',
  );
  return PY_LOADER.test(code);
}

function unclosedParens(line: string): number {
  let depth = 0;
  for (const ch of line) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
  }
  return depth;
}

function splitTopLevel(line: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    else if (depth === 0 && ch === sep) {
      parts.push(line.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(line.slice(start));
  return parts;
}

function stripPythonCompoundHeader(stmt: string): string {
  if (/^(?:from(?:\s|\.)|import(?:\s|\())/u.test(stmt)) return stmt;
  let depth = 0;
  let lastColon = -1;
  for (let i = 0; i < stmt.length; i += 1) {
    const ch = stmt[i]!;
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1;
    else if (depth === 0 && ch === ':') lastColon = i;
  }
  return lastColon === -1 ? stmt : stmt.slice(lastColon + 1).trim();
}

function parsePythonImport(stmt: string): ParsedPythonImport | null {
  const plain = /^import\s+(.+)$/u.exec(stmt);
  if (plain) {
    const names: string[] = [];
    for (const part of plain[1]!.split(',')) {
      const match = PY_IMPORT_ITEM.exec(part.trim());
      if (!match) return null;
      names.push(match[1]!);
    }
    return names.length ? { dots: 0, mod: '', names, wildcard: false } : null;
  }
  const fromMatch = /^from(?:\s+|\s*(?=\.))([\p{L}\p{N}_.]+)\s+import(?:\s+|\s*(?=\())(.+)$/u.exec(
    stmt,
  );
  if (!fromMatch) return null;
  const parent = fromMatch[1]!;
  const dots = /^\.*/u.exec(parent)![0].length;
  const rawMod = parent.slice(dots);
  if (rawMod && !PY_DOTTED.test(rawMod)) return null;
  if (dots === 0 && !rawMod) return null;
  let rhs = fromMatch[2]!.trim();
  if (rhs === '*') {
    return { dots, mod: rawMod.replaceAll('.', '/'), names: [], wildcard: true };
  }
  const grouped = rhs.startsWith('(');
  if (grouped) {
    if (!rhs.endsWith(')')) return null;
    rhs = rhs.slice(1, -1).trim();
  }
  if (rhs.includes('(') || rhs.includes(')')) return null;
  const parts = rhs.split(',');
  if (grouped && parts.length > 1 && parts[parts.length - 1]!.trim() === '') parts.pop();
  const names: string[] = [];
  for (const part of parts) {
    const match = PY_FROM_ITEM.exec(part.trim());
    if (!match || !PY_IDENT.test(match[1]!)) return null;
    names.push(match[1]!);
  }
  return names.length ? { dots, mod: rawMod.replaceAll('.', '/'), names, wildcard: false } : null;
}

function extractPythonImportStatements(text: string): {
  readonly statements: readonly string[];
  readonly parsed: readonly ParsedPythonImport[];
  readonly fallback: boolean;
} {
  const joined = stripPythonStringsAndComments(text).replace(/\\\r?\n/gu, ' ');
  const rawLines = joined.split(/\r?\n/u);
  const statements: string[] = [];
  const parsed: ParsedPythonImport[] = [];
  let fallback = false;
  for (let index = 0; index < rawLines.length; index += 1) {
    let line = rawLines[index]!;
    if (!/\bimport\b/u.test(line)) continue;
    let open = unclosedParens(line);
    while (open > 0 && index + 1 < rawLines.length) {
      index += 1;
      const next = rawLines[index]!;
      line += ' ' + next;
      for (const ch of next) {
        if (ch === '(') open += 1;
        else if (ch === ')' && open > 0) open -= 1;
      }
    }
    for (const rawStmt of splitTopLevel(line, ';')) {
      if (!/\bimport\b/u.test(rawStmt)) continue;
      const stmt = stripPythonCompoundHeader(rawStmt.trim());
      const entry = parsePythonImport(stmt);
      if (!entry) {
        fallback = true;
        continue;
      }
      if (entry.wildcard) fallback = true;
      // Relative names bind only under the resolved package, never as global words.
      if (entry.dots === 0) statements.push(stmt);
      parsed.push(entry);
    }
  }
  return { statements, parsed, fallback };
}

function extractReferences(
  judgedPath: string,
  text: string,
  side: ReferenceSide,
): ExtractedReferences {
  const judgedDir = posix.dirname(judgedPath);
  const relativePaths: string[] = [];
  const indexOnlyDirs: string[] = [];
  const pyRelativeDirs: string[] = [];
  const importPathSuffixes: string[] = [];
  const importModuleSuffixes: string[] = [];
  const stringPathSuffixes: string[] = [];
  const stringModuleSuffixes: string[] = [];
  const workspaceDirs: string[] = [];
  let fallback = false;

  // Point 2 (string path/module suffixes, in-role only per Point 5): strings without whitespace.
  for (const [, , raw] of text.matchAll(QUOTED_NO_SPACE)) {
    if (!raw || raw.includes('://') || /^[./]+$/u.test(raw)) continue;
    const cleanRaw = raw.replace(/[?#].*$/u, '');
    if (!cleanRaw || /^[./]+$/u.test(cleanRaw)) continue;
    if (/^\.\.?\//u.test(cleanRaw)) {
      const joined = foldPath(posix.join(judgedDir, cleanRaw)).replace(/\/+$/u, '');
      if (joined && joined !== '.') relativePaths.push(joined);
      continue;
    }
    const stripped = cleanRaw.replace(/^[~$@#]+\/?|^\/+/u, '');
    if (!stripped) continue;
    if (stripped.includes('/')) {
      stringPathSuffixes.push(foldPath(stripped).replace(/\/+$/u, ''));
    } else if (stripped.includes('.')) {
      stringPathSuffixes.push(foldPath(stripped));
      stringModuleSuffixes.push(foldPath(stripped.replaceAll('.', '/')));
    }
  }

  if (JS_EXT.test(judgedPath)) {
    const clean = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu, ' ');
    const source = clean === text ? text : `${text}\n${clean}`;
    if (JS_DYNAMIC_OR_LOADER.test(source)) fallback = true;
    const refText: string[] = [];
    for (const [, , specifier] of source.matchAll(JS_SPECIFIER)) {
      if (!specifier) continue;
      if (specifier.includes('${')) {
        fallback = true;
        continue;
      }
      // A leading hash is a package import alias, not a URL fragment.
      const cleanSpec = specifier.replace(/\?.*$|(?<!^)#.*$/u, '');
      if (/^\.\.?(?:\/\.\.?)*\/?$/u.test(cleanSpec)) {
        const dir = foldPath(posix.join(judgedDir, cleanSpec)).replace(/\/+$/u, '');
        indexOnlyDirs.push(dir === '.' ? '' : dir);
        continue;
      }
      if (/^\.\.?\//u.test(cleanSpec)) {
        relativePaths.push(foldPath(posix.join(judgedDir, cleanSpec)).replace(/\/+$/u, ''));
        continue;
      }
      if (cleanSpec.startsWith('/')) {
        const stripped = cleanSpec.replace(/^\/+/u, '');
        if (stripped) {
          importPathSuffixes.push(foldPath(stripped).replace(/\/+$/u, ''));
          refText.push(stripped);
        }
        continue;
      }
      if (cleanSpec.toLowerCase().startsWith('node:')) continue;
      refText.push(cleanSpec);
      const stripped = cleanSpec.replace(/^[~$@#]+\/?/u, '');
      if (stripped.includes('/')) {
        importPathSuffixes.push(foldPath(stripped).replace(/\/+$/u, ''));
      } else if (stripped) {
        importModuleSuffixes.push(foldPath(stripped));
      }
      const pkg = barePackageRoot(cleanSpec);
      const roots = side.workspaceRoots.get(pkg);
      if (roots) workspaceDirs.push(...roots);
      if (!side.knownJsPackages.has(pkg) && !isBuiltin(cleanSpec)) {
        fallback = true;
      }
    }
    return {
      relativePaths,
      indexOnlyDirs,
      pyRelativeDirs,
      importPathSuffixes,
      importModuleSuffixes,
      stringPathSuffixes,
      stringModuleSuffixes,
      workspaceDirs,
      refWords: wordsOf(refText.join(' ')),
      fallback,
    };
  }

  if (PY_EXT.test(judgedPath)) {
    if (hasPythonLoader(text)) fallback = true;
    const pyImports = extractPythonImportStatements(text);
    if (pyImports.fallback) fallback = true;
    for (const { dots, mod, names } of pyImports.parsed) {
      if (dots > 0) {
        const base = posix.join(judgedDir, '../'.repeat(dots - 1));
        const prefix = mod ? posix.join(base, mod) : base;
        if (mod) pyRelativeDirs.push(foldPath(prefix));
        else pyRelativeDirs.push(foldPath(posix.join(base, '__init__')));
        for (const name of names)
          pyRelativeDirs.push(foldPath(posix.join(prefix, name.replaceAll('.', '/'))));
      } else {
        if (mod) importModuleSuffixes.push(foldPath(mod));
        for (const name of names) {
          const full = mod ? `${mod}/${name.replaceAll('.', '/')}` : name.replaceAll('.', '/');
          importModuleSuffixes.push(foldPath(full));
        }
      }
    }
    return {
      relativePaths,
      indexOnlyDirs,
      pyRelativeDirs,
      importPathSuffixes,
      importModuleSuffixes,
      stringPathSuffixes,
      stringModuleSuffixes,
      workspaceDirs,
      refWords: wordsOf(pyImports.statements.join('\n')),
      fallback,
    };
  }

  return {
    relativePaths,
    indexOnlyDirs,
    pyRelativeDirs,
    importPathSuffixes,
    importModuleSuffixes,
    stringPathSuffixes,
    stringModuleSuffixes,
    workspaceDirs,
    refWords: wordsOf(
      text.replace(QUOTED_NO_SPACE, (match, _quote: string, raw: string) =>
        /^\.\.?\//u.test(raw) ? ' ' : match,
      ),
    ),
    fallback,
  };
}

function matchesSuffixes(
  foldedTarget: string,
  targetStemPath: string,
  suffixes: readonly string[],
): boolean {
  for (const suffix of suffixes) {
    if (foldedTarget === suffix || foldedTarget.endsWith(`/${suffix}`)) return true;
    if (suffix.includes('/')) {
      const suffixStem = stemPath(suffix);
      if (targetStemPath === suffixStem || targetStemPath.endsWith(`/${suffixStem}`)) return true;
    }
  }
  return false;
}

function matchesModules(
  foldedTarget: string,
  targetStemPath: string,
  targetDir: string,
  targetStem: string,
  isJs: boolean,
  isPy: boolean,
  modules: readonly string[],
): boolean {
  if (isPy && !PY_TARGET_EXT.test(foldedTarget)) return false;
  if (isJs && !JS_EXT.test(foldedTarget)) return false;
  for (const mod of modules) {
    if (
      targetStemPath === mod ||
      targetStemPath.endsWith(`/${mod}`) ||
      ((wordKey(targetStem) === 'init' || wordKey(targetStem) === 'index') &&
        (targetDir === mod || targetDir.endsWith(`/${mod}`)))
    ) {
      return true;
    }
  }
  return false;
}

function matchesTarget(
  judgedPath: string,
  refs: ExtractedReferences,
  targetPath: string,
  inRole: boolean,
): boolean {
  const foldedTarget = foldPath(targetPath);
  const foldedJudged = foldPath(judgedPath);
  // Point 1: the file itself.
  if (foldedTarget === foldedJudged) return true;

  const targetStemPath = stemPath(targetPath);
  const targetDir = foldDir(targetPath);
  const targetBase = posix.basename(foldedTarget);
  const targetStem = firstDotStem(targetBase);
  const isJs = JS_EXT.test(judgedPath);
  const isPy = PY_EXT.test(judgedPath);

  // Point 2a: relative references (same path up to first dot, or file directly in that folder;
  // bare `.` / `..` imports match index in that folder; Python relative imports match stem or __init__).
  for (const rel of refs.relativePaths) {
    const relStem = stemPath(rel);
    if (wordKey(targetStemPath) === wordKey(relStem) || wordKey(targetDir) === wordKey(rel))
      return true;
  }
  for (const dir of refs.indexOnlyDirs) {
    if (targetDir === dir && wordKey(targetStem) === 'index') return true;
  }
  for (const rel of refs.pyRelativeDirs) {
    if (
      wordKey(targetStemPath) === wordKey(rel) ||
      (wordKey(targetDir) === wordKey(rel) && targetStem === '__init__')
    )
      return true;
  }

  // Point 2b + Point 5: workspace packages and full JS/TS/Vue/Svelte or Python import paths/module names count inside and outside the role.
  for (const ws of refs.workspaceDirs) {
    if (ws === '' || foldedTarget === ws || foldedTarget.startsWith(`${ws}/`)) return true;
  }
  if (matchesSuffixes(foldedTarget, targetStemPath, refs.importPathSuffixes)) return true;
  if (
    matchesModules(
      foldedTarget,
      targetStemPath,
      targetDir,
      targetStem,
      isJs,
      isPy,
      refs.importModuleSuffixes,
    )
  ) {
    return true;
  }

  // Point 4 (Python conftest.py): applies for every Python file below it.
  const judgedDir = foldDir(judgedPath);
  const inSameOrAncestorDir =
    targetDir === '' || judgedDir === targetDir || judgedDir.startsWith(`${targetDir}/`);
  if (isPy && targetBase === 'conftest.py' && inSameOrAncestorDir) return true;

  // Point 5: outside the role's paths, only relative references and full import paths/module names count.
  if (!inRole) return false;

  // Point 2 (string path/module suffixes): apply within the role's paths.
  if (matchesSuffixes(foldedTarget, targetStemPath, refs.stringPathSuffixes)) return true;
  if (
    matchesModules(
      foldedTarget,
      targetStemPath,
      targetDir,
      targetStem,
      false,
      isPy,
      refs.stringModuleSuffixes,
    )
  ) {
    return true;
  }

  // Point 4 (by place): all languages outside the named-import list match same ending in same/ancestor dir.
  const isPlaceLang = !NAMED_LANG_EXT.test(judgedPath);
  if (isPlaceLang) {
    const judgedExt = posix.extname(foldedJudged);
    if (judgedExt && judgedExt === posix.extname(foldedTarget) && inSameOrAncestorDir) return true;
  }

  // Point 3: by name, only below the role's paths.
  if (isPy && !PY_TARGET_EXT.test(foldedTarget)) return false;
  const stemKey = wordKey(targetStem);
  if (targetStem === '__init__') {
    const folderKey = targetDir ? wordKey(posix.basename(targetDir)) : '';
    if (folderKey && refs.refWords.has(folderKey)) return true;
  } else {
    if (stemKey && refs.refWords.has(stemKey)) return true;
    if (FOLDER_AND_SELF_STEMS.has(stemKey) && targetDir) {
      const folderKey = wordKey(posix.basename(targetDir));
      if (folderKey && refs.refWords.has(folderKey)) return true;
    }
  }

  // For JS and Point 4 languages, folder names of target count when judged is not below that folder name.
  if ((isJs || isPlaceLang) && targetDir) {
    const judgedFolders = new Set(judgedDir ? judgedDir.split('/').map(wordKey) : []);
    for (const seg of targetDir.split('/')) {
      const segKey = wordKey(seg);
      if (segKey && !judgedFolders.has(segKey) && refs.refWords.has(segKey)) return true;
    }
  }
  return false;
}

function hitsSymlink(
  judgedPath: string,
  refs: ExtractedReferences,
  link: string,
  inRole: boolean,
): boolean {
  if (matchesTarget(judgedPath, refs, link, inRole)) return true;
  // A relative reference passing through a symlinked ancestor directory also falls back.
  for (const rel of [...refs.relativePaths, ...refs.pyRelativeDirs, ...refs.indexOnlyDirs]) {
    if (wordKey(rel) === wordKey(link) || wordKey(rel).startsWith(`${wordKey(link)}/`)) return true;
  }
  // Imports can be rooted below a source folder. Match whole path segments only.
  for (const specifier of [...refs.importPathSuffixes, ...refs.importModuleSuffixes]) {
    for (let start = 0; start < link.length; start = link.indexOf('/', start) + 1) {
      const suffix = link.slice(start);
      if (specifier === suffix || specifier.startsWith(`${suffix}/`)) return true;
      if (!suffix.includes('/')) break;
    }
  }
  return false;
}

/**
 * Whether any moved path affects `judgedPath` on `side` under the 6-point reference rule.
 * Returns `true` if any moved path is referenced or if a Point 6 fallback triggers while `planMoved`.
 */
export function isJudgedAffected(
  judgedPath: string,
  text: string,
  side: ReferenceSide,
  moved: readonly string[],
  inRole: (path: string) => boolean,
  planMoved: boolean,
): boolean {
  const refs = extractReferences(judgedPath, text, side);
  if (refs.fallback && planMoved) return true;
  for (const path of moved) {
    const folded = foldPath(path);
    // Even outside the QA scope, changing a link on the way to a dependency changes its target.
    if (
      side.links.has(folded)
        ? hitsSymlink(judgedPath, refs, folded, inRole(path))
        : matchesTarget(judgedPath, refs, path, inRole(path))
    )
      return true;
  }
  // Point 6: any reference hitting or passing through a tracked symlink falls back to the base-path rule.
  if (planMoved && side.links.size > 0) {
    for (const link of side.links) {
      if (hitsSymlink(judgedPath, refs, link, inRole(link))) return true;
    }
  }
  return false;
}
