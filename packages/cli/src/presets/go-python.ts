import { posix } from 'node:path';
import { MAXIMUM_COMMANDS } from '../commands/limits.ts';
import { isDefaultPythonFile, isPytestConfig, markers as pythonMarkers } from './python.ts';
import type { PresetCommand, PresetProject } from './types.ts';

const ignored =
  /(?:^|\/)(?:\.git|\.github|\.local|\.?venv|node_modules|vendor|_vendored|deps|third_party|testdata|fixtures|examples?|samples?|docs|bin|obj|target|build|dist)\//iu;

function possibleSuite(file: string): boolean {
  if (!file.endsWith('.py') || ignored.test(file)) return false;
  const name = posix.basename(file);
  return (
    isDefaultPythonFile(name) ||
    name === 'tests.py' ||
    (name !== '__init__.py' && name !== 'conftest.py' && /(?:^|\/)tests?\//u.test(file))
  );
}

function otherPythonSetup(path: string): boolean {
  if (path === 'requirements-test.txt' || ignored.test(path)) return false;
  const name = posix.basename(path);
  return (
    name === 'conftest.py' ||
    pythonMarkers.includes(name) ||
    isPytestConfig(name) ||
    /^requirements.*\.txt$/iu.test(name)
  );
}

// A direct recipe for this file and a matching dependency, with no competing setup.
function plainPytest(file: string, { paths, read }: PresetProject): boolean {
  if (!/^(?:\w[\w.-]*\/)*\w[\w.-]*\.py$/u.test(file) || !isDefaultPythonFile(file)) return false;
  if (!paths.includes('Makefile') || !paths.includes('requirements-test.txt')) return false;
  if (paths.some(otherPythonSetup)) return false;
  const requirements = read('requirements-test.txt')?.trim() ?? '';
  if (!/^pytest(?:==\d+\.\d+\.\d+)?$/iu.test(requirements)) return false;
  const recipe = read('Makefile')?.trim().split(/\r?\n/u);
  return (
    recipe?.length === 2 &&
    /^[\w-]+:$/u.test(recipe[0]!) &&
    recipe[1] === '\tpython -m pytest ' + file
  );
}

/** Named setup options replace the Go commands. Show one entry to append instead. */
export function goPythonNote(
  configured: readonly PresetCommand[],
  project: PresetProject,
): string | null {
  if (
    !configured.length ||
    configured.some(
      ({ tool, args = [] }) => tool !== 'go' || args[args[0] === '-C' ? 2 : 0] !== 'test',
    )
  )
    return null;
  const files = project.paths.filter(possibleSuite);
  const first = files[0];
  if (!first) return null;
  const subject =
    'No separate Python command is configured for ' +
    JSON.stringify(first) +
    (files.length > 1 ? ' and ' + (files.length - 1) + ' more possible test files' : '') +
    '. ';
  if (
    configured.length >= MAXIMUM_COMMANDS ||
    configured.some(({ name }) => name === 'python-tests')
  )
    return (
      subject + 'Review the Python suite and the existing commands before adding a test runner.'
    );
  const known = files.length === 1 && plainPytest(first, project);
  const report = '{reports}/python.xml';
  const extra: PresetCommand = {
    name: 'python-tests',
    tool: known ? 'python' : '<program>',
    args: known
      ? [
          '-B',
          '-m',
          'pytest',
          '-o',
          'cache_dir={reports}/pytest-cache',
          first,
          '--junitxml=' + report,
        ]
      : ['<arguments to run the suite and write JUnit XML to ' + report + '>'],
    format: 'junit-xml',
    reports: [{ files: report }],
  };
  const next = known
    ? 'The Makefile runs pytest. First check that its target passes with requirements-test.txt installed in the verification environment.'
    : 'If these are tests, confirm the runner, dependencies and required services. Replace the placeholders in this template before use.';
  return (
    subject +
    next +
    ' Keep the Go commands and append the entry to evidence.stack.commands in temrax.config.json on the default branch.\n' +
    JSON.stringify(extra)
  );
}
