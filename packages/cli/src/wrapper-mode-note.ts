// Setup warning for tracked POSIX wrapper scripts committed without execute permission (`100644`).
// On Windows `temrax deliver` still passes via the `.cmd`/`.bat` twin, then Linux and macOS stop
// with `tool_not_executable`.
import { lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { Host } from './host.ts';
import { runGit } from './init-advice.ts';
import { shellWord } from './shell-word.ts';

const WINDOWS_SCRIPT = /\.(?:cmd|bat|exe)$/iu;

/** Git's executable bit and the working file's permissions can differ after update-index. */
export function nonExecutableWrapperNotes(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  commands: readonly TestCommandConfig[],
  committed: boolean,
): readonly string[] {
  if (!committed) return [];
  const wrapperPaths = [
    ...new Set(
      commands.flatMap(({ cwd, tool }) => {
        if (!tool.startsWith('./')) return [];
        const script = tool.slice(2);
        if (script === '' || WINDOWS_SCRIPT.test(script)) return [];
        const joined = cwd === undefined || cwd === '.' ? script : posix.join(cwd, script);
        return [posix.normalize(joined)];
      }),
    ),
  ];
  if (wrapperPaths.length === 0) return [];
  const output = runGit(host, root, [
    '--literal-pathspecs',
    'ls-files',
    '--stage',
    '-z',
    '--',
    ...wrapperPaths,
  ]);
  if (output === null || output === '') return [];
  // update-index --chmod also stages the working file. A clean index alone is not enough.
  const status = runGit(host, root, [
    '--no-optional-locks',
    '--literal-pathspecs',
    // chmod alone leaves the content that update-index would stage unchanged.
    '-c',
    'core.fileMode=false',
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--untracked-files=no',
    '--',
    ...wrapperPaths,
  ]);
  const changed = new Set(
    status === null ? wrapperPaths : status.split('\0').map((entry) => entry.slice(3)),
  );
  return wrapperModeNotes(host.platform, root, wrapperPaths, output, changed);
}

function workingMode(file: string): number | null {
  try {
    const stats = lstatSync(file);
    return stats.isFile() ? stats.mode : null;
  } catch {
    return null;
  }
}

export function wrapperModeNotes(
  platform: NodeJS.Platform,
  root: string,
  wrapperPaths: readonly string[],
  output: string,
  changed: ReadonlySet<string> = new Set(),
): readonly string[] {
  const wanted = new Set(wrapperPaths);
  const modes = new Map<string, string>();
  for (const entry of output.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const meta = entry.slice(0, tab);
    const path = entry.slice(tab + 1);
    if (!wanted.has(path)) continue;
    if (/^100(?:644|755) [0-9a-f]+ 0$/u.test(meta)) modes.set(path, meta.slice(0, 6));
  }
  return [...modes.keys()].sort().flatMap((path) => {
    const indexed = modes.get(path) === '100755';
    if (indexed && platform === 'win32') return [];
    const mode = workingMode(join(root, path));
    if (indexed && (mode === null || (mode & 0o111) !== 0)) return [];
    const word = shellWord(path);
    const local =
      word === null || mode === null
        ? 'On Linux and macOS, make the wrapper executable in the working tree.'
        : `On Linux and macOS, make the working tree file executable with chmod +x ${word}`;
    if (indexed)
      return [`Tracked wrapper "${path}" lacks execute permission in this checkout. ${local}`];
    const fix = changed.has(path)
      ? 'Finish and review changes to this wrapper before marking it executable in Git.'
      : word === null
        ? 'Mark that path executable in Git with git update-index --chmod=+x and commit it on the default branch.'
        : `Run this and commit it on the default branch: git update-index --chmod=+x ${word} (index only).`;
    return [
      `Tracked wrapper "${path}" is committed without execute permission (mode 100644); verification on Linux and macOS stops with tool_not_executable. ${fix} ${local}`,
    ];
  });
}
