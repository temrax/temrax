// The module graph of a wrapper's launcher, read and never run. A launcher file imports only Node's
// built-in modules (`node:…`, as Node itself names them) and files of its own folder
// (`./<name>.ts`); any other import, a dynamic import or CommonJS loading is refused. The wrapper
// stays without packages, so it needs no install step and no lock file. Which modules a file
// imports is read by a module reader (module.ts reads it exactly, with V8's own parser).

import { isBuiltin } from 'node:module';

import { utf8 } from './json.ts';

export type LauncherReason =
  'launcher_syntax' | 'launcher_import_form' | 'launcher_import_unresolved';

/** What a module reader answers for one file's text. */
export interface ModuleRead {
  /** Whether Node would load the text as a TypeScript module: its types strip and it parses. */
  readonly parses: boolean;
  /** The specifiers it imports statically, or null when they cannot be read in an accepted form. */
  readonly specifiers: readonly string[] | null;
}

export type ModuleReader = (text: string) => ModuleRead;

const OWN_FOLDER = /^\.\/([A-Za-z0-9_-]+\.ts)$/u;

function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export interface GraphCheck {
  readonly reasons: readonly LauncherReason[];
  /** Every file of the graph that was found, the entry first. */
  readonly files: readonly string[];
}

/**
 * Walks the launcher's graph from its entry over one commit's files: every file present, a module
 * Node would load (when `checkSyntax`), importing only in the accepted forms. A file that does not
 * parse (when `checkSyntax`) or whose imports cannot be read is followed no further. The reasons are
 * the union over all files.
 */
export function launcherGraph(
  entry: string,
  blob: (path: string) => Uint8Array | null,
  read: ModuleReader,
  checkSyntax: boolean,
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
    if (text === undefined) {
      reasons.add('launcher_syntax');
      continue;
    }
    const module = read(text);
    if (checkSyntax && !module.parses) {
      reasons.add('launcher_syntax');
      continue;
    }
    if (module.specifiers === null) {
      if (module.parses) reasons.add('launcher_import_form');
      continue;
    }
    for (const specifier of module.specifiers) {
      if (specifier.startsWith('node:') && isBuiltin(specifier)) continue;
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
