// The module graph of a wrapper's launcher, read as text and never run. A launcher file imports only
// Node's built-in modules (`node:…`) and files of its own folder (`./<name>.ts`), each with a static
// declaration at the start of a line, as the formatter writes it. Any other form (a package, a path
// outside the folder, a dynamic import, CommonJS loading) is refused: the wrapper stays without
// packages, so it needs no install step and no lock file.

import { utf8 } from './json.ts';

export type LauncherReason =
  'launcher_syntax' | 'launcher_import_form' | 'launcher_import_unresolved';

// A static import or re-export ending in its module specifier, and a bare import.
const FROM_DECLARATION = /^(?:import|export)\s[^;]*?\sfrom\s+'([^'\n]+)';$/gmu;
const BARE_IMPORT = /^import\s+'([^'\n]+)';$/gmu;
const IMPORT_LINE = /^import\b/gmu;
const DYNAMIC = /\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/u;
const BUILT_IN = /^node:[a-z_/]+$/u;
const OWN_FOLDER = /^\.\/([A-Za-z0-9_-]+\.ts)$/u;

/** The specifiers a file imports, or the form reason when it uses another form. */
export function importsOf(text: string): { specifiers: string[] } | { reason: LauncherReason } {
  if (DYNAMIC.test(text)) return { reason: 'launcher_import_form' };
  const specifiers: string[] = [];
  const starts = new Set<number>();
  for (const pattern of [FROM_DECLARATION, BARE_IMPORT]) {
    for (const match of text.matchAll(pattern)) {
      specifiers.push(match[1]!);
      starts.add(match.index);
    }
  }
  // Every line that begins with `import` must begin a declaration read above.
  for (const match of text.matchAll(IMPORT_LINE))
    if (!starts.has(match.index)) return { reason: 'launcher_import_form' };
  return { specifiers };
}

function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export interface GraphCheck {
  readonly reasons: readonly LauncherReason[];
  /** Every file of the graph that was found, the entry first. */
  readonly files: readonly string[];
}

/**
 * Walks the launcher's graph from its entry over one commit's files: every file present, accepted
 * by Node's syntax check, importing only in the accepted forms. `syntaxOk` is left out where only
 * the file set is wanted. The reasons are the union over all files.
 */
export function launcherGraph(
  entry: string,
  blob: (path: string) => Uint8Array | null,
  syntaxOk?: (text: string) => boolean,
): GraphCheck {
  const reasons = new Set<LauncherReason>();
  const files: string[] = [];
  const queue = [entry];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const path = queue.shift()!;
    const bytes = blob(path);
    if (bytes === null) {
      reasons.add('launcher_import_unresolved');
      continue;
    }
    files.push(path);
    const text = utf8(bytes);
    if (text === undefined || (syntaxOk !== undefined && !syntaxOk(text))) {
      reasons.add('launcher_syntax');
      if (text === undefined) continue;
    }
    const found = importsOf(text);
    if ('reason' in found) {
      reasons.add(found.reason);
      continue;
    }
    for (const specifier of found.specifiers) {
      if (BUILT_IN.test(specifier)) continue;
      const own = OWN_FOLDER.exec(specifier);
      if (own === null) {
        reasons.add('launcher_import_form');
        continue;
      }
      const next = folderOf(path) + own[1]!;
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return { reasons: [...reasons], files };
}
