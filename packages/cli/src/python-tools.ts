// Which tools with a cache or an environment of their own a Python project declares, by the file that does so.
// A word in a comment, a description or the name of the project is no declaration.
import { posix } from 'node:path';
import { declarations } from './presets/rust.ts';

/** The folder that each tool fills in the project. */
const FOLDERS: Readonly<Record<string, string>> = {
  pytest: '.pytest_cache',
  hypothesis: '.hypothesis',
  ruff: '.ruff_cache',
  mypy: '.mypy_cache',
};
export const TOOL_FOLDERS: readonly string[] = [...Object.values(FOLDERS), '.venv'];

/** A file that only its tool reads. */
const OWN_FILE: Readonly<Record<string, string>> = {
  'pytest.ini': '.pytest_cache',
  '.pytest.ini': '.pytest_cache',
  'pytest.toml': '.pytest_cache',
  '.pytest.toml': '.pytest_cache',
  'conftest.py': '.pytest_cache',
  'ruff.toml': '.ruff_cache',
  '.ruff.toml': '.ruff_cache',
  'mypy.ini': '.mypy_cache',
  '.mypy.ini': '.mypy_cache',
  'uv.lock': '.venv',
};

/** The tool that a requirement such as `pytest-cov>=5` or `mypy[reports]` brings. */
function requiredTool(requirement: string): string | undefined {
  const name = /^\s*([a-z\d](?:[\w.-]*[a-z\d])?)/iu.exec(requirement)?.[1]?.toLowerCase();
  return name === undefined ? undefined : /^pytest[-_.]/u.test(name) ? 'pytest' : name;
}

/** The tools of a `pyproject.toml`: a table of its own, or an entry among the dependencies. */
function tomlTools(text: string): readonly (string | undefined)[] {
  const tools: (string | undefined)[] = [];
  let table = '';
  let listed = false;
  for (const line of declarations(text) ?? []) {
    const header = listed ? null : /^\[+\s*([^\]]+?)\s*\]+$/u.exec(line);
    if (header) {
      table = header[1]!.replace(/["']/gu, '');
      tools.push(/^tool\.([\w-]+)/u.exec(table)?.[1]);
      continue;
    }
    const entry: RegExpExecArray | null = listed
      ? null
      : /^["']?([\w.-]+)["']?\s*=\s*(.*)$/u.exec(line);
    const ofDependencies = /(?:^|[.-])dependenc(?:ies|y-groups)$/u;
    // Poetry gives each dependency a key of its own.
    if (entry && ofDependencies.test(table) && !entry[2]!.startsWith('['))
      tools.push(requiredTool(entry[1]!));
    if (entry && entry[2]!.startsWith('['))
      listed = ofDependencies.test(table) || ofDependencies.test(entry[1]!);
    if (!listed) continue;
    const strings = line.match(/"[^"]*"|'[^']*'/gu) ?? [];
    tools.push(...strings.map((string) => requiredTool(string.slice(1, -1))));
    // The brackets of an extra such as "mypy[reports]" stand in quotes.
    if (line.replace(/"[^"]*"|'[^']*'/gu, '').includes(']')) listed = false;
  }
  return tools;
}

const linesOf = (text: string, pattern: RegExp) =>
  text.split(/\r?\n/u).map((line) => pattern.exec(line)?.[1]);

/** The folders that the tools declared in this file fill. `read` is asked only for a file that can declare one. */
export function declaredFolders(
  path: string,
  read: (path: string) => string | null,
): readonly string[] {
  const name = posix.basename(path);
  const own = OWN_FILE[name];
  if (own !== undefined) return [own];
  const toolsIn =
    name === 'pyproject.toml'
      ? tomlTools
      : name === 'setup.cfg' || name === 'tox.ini'
        ? (text: string) => linesOf(text, /^\[(?:tool:)?(pytest|mypy)\]/u)
        : name === '.pre-commit-config.yaml'
          ? (text: string) =>
              linesOf(
                text,
                /^\s*(?:-\s+)?id:\s*["']?(ruff|mypy)(?:-(?:check|format))?["']?\s*(?:#.*)?$/u,
              )
          : /(?:^|\/)[\w.-]*requirements[\w.-]*(?:\/[\w.-]+)?\.(?:txt|in)$/u.test(path)
            ? (text: string) => text.split(/\r?\n/u).map(requiredTool)
            : null;
  const text = toolsIn === null ? null : read(path);
  if (text === null) return [];
  const folders = toolsIn!(text).map((tool) => (tool === undefined ? undefined : FOLDERS[tool]));
  return [...new Set(folders.filter((folder) => folder !== undefined))];
}
