// Path classes of a Python project. A test file is a candidate of one of the composed runners; the
// other classes go by the file's name. A path no rule names stays unmapped (`null`), so a change to
// it is unknown to the selection, never unaffected.
import { posix } from 'node:path';

export const pathClasses = ['configuration', 'documentation', 'source', 'test'] as const;
export type PathClass = (typeof pathClasses)[number];

const configurationNames: ReadonlySet<string> = new Set([
  'pyproject.toml',
  'setup.cfg',
  'setup.py',
  'tox.ini',
  'pytest.ini',
  '.pytest.ini',
  'conftest.py',
  'noxfile.py',
  'Pipfile',
  'Pipfile.lock',
  'poetry.lock',
  'pdm.lock',
  'uv.lock',
  '.python-version',
  'MANIFEST.in',
]);
const configurationPattern = /^requirements(?:[-_.][^/]*)?\.txt$/u;
const sourcePattern = /\.pyi?$/u;
const documentationPattern = /\.(?:md|rst)$/u;

export function classifyPath(path: string, tests: ReadonlySet<string>): PathClass | null {
  if (tests.has(path)) return 'test';
  const name = posix.basename(path);
  if (configurationNames.has(name) || configurationPattern.test(name)) return 'configuration';
  if (sourcePattern.test(name)) return 'source';
  if (documentationPattern.test(name)) return 'documentation';
  return null;
}
