// Path classes of a Node project. A test file is a file one of the composed runners runs; the
// other classes go by the file's name. A path no rule names stays unmapped (`null`), so a change
// to it is unknown to the selection, never unaffected.
import { posix } from 'node:path';

export const pathClasses = ['configuration', 'documentation', 'source', 'test'] as const;
export type PathClass = (typeof pathClasses)[number];

const configurationNames = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  '.npmrc',
  '.nvmrc',
  '.node-version',
]);
const configurationPattern = /^(?:tsconfig(?:\.[^/]+)?\.json|[^/]+\.config\.(?:[cm]?[jt]s))$/u;
const sourcePattern = /\.(?:[cm]?[jt]s|[jt]sx|json)$/u;

export function classifyPath(path: string, tests: ReadonlySet<string>): PathClass | null {
  if (tests.has(path)) return 'test';
  const name = posix.basename(path);
  if (configurationNames.has(name) || configurationPattern.test(name)) return 'configuration';
  if (sourcePattern.test(name)) return 'source';
  if (name.endsWith('.md')) return 'documentation';
  return null;
}
