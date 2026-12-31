// A Node.js of a few bytes for the invented projects. Every check of a run hashes the programs it
// binds, and the real one has about a hundred megabytes. The shell replaces itself with the real
// program, so the process number, the arguments and the exit code are those of Node.js itself.
// Tests about the binding of tools or about the real program do not use it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { Host } from '../../src/host.ts';

const made = new Set<string>();

/** Whether a program is the running Node.js or one that `withSmallNode` has made for it. */
export const isTestNode = (executable: string) =>
  executable === process.execPath || made.has(executable);

/** The world with a small `node` for its host, also first on the `PATH` of its commands. */
export function withSmallNode<W extends { readonly root: string; readonly host: Host }>(
  world: W,
): W {
  const { root, host } = world;
  // Windows starts no script as a program, so the real one stays there.
  if (host.platform === 'win32') return world;
  const folder = join(root, 'small-node');
  const node = join(folder, 'node');
  mkdirSync(folder);
  // In single quotes the shell takes every character of the path as it is.
  const real = `'${process.execPath.replaceAll("'", `'\\''`)}'`;
  writeFileSync(node, `#!/bin/sh\nexec ${real} "$@"\n`, { mode: 0o755 });
  made.add(node);
  const PATH = [folder, host.environment['PATH']].filter(Boolean).join(delimiter);
  return { ...world, host: { ...host, node, environment: { ...host.environment, PATH } } };
}
