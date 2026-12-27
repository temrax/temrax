import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { isAbsolute, join, relative, sep, resolve, dirname } from 'node:path';
import { API } from 'typescript/unstable/sync';
import { isCallExpression, isStringLiteralLikeNode, type Node } from 'typescript/unstable/ast';

interface Component {
  name: string;
  version: string;
  private?: boolean;
  exports?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}
const fields = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
  'devDependencies',
] as const;
const quoted = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
const blockName = (name: string) => name.replace(/^@temrax\//, '');

function readDirections(register: string) {
  const rows = new Map<string, number>();
  const allowed = new Map<string, Set<string>>();
  const table = register.split('## Building blocks and permitted dependencies')[1];
  assert.ok(table, 'Missing dependency table');
  for (const line of table.split(/\r?\n/)) {
    const match = /^\|\s*(\d+)\s*\|([^|]+)\|([^|]+)\|$/.exec(line);
    if (!match) continue;
    const number = Number(match[1]);
    const names =
      number === 3
        ? [
            'vcs-local',
            'telemetry',
            'resources',
            'stack-node',
            'runner-node',
            'runner-vitest',
            'runner-playwright',
            'stack-python',
            'runner-pytest',
            'ci-github-actions',
            'vcs-github',
          ]
        : number === 15
          ? ['temrax', 'mcp']
          : quoted(match[2]!);
    const targets = match[3]!.trim();
    const range = /^Rows 1–(\d+)(?:\.|$)/.exec(targets);
    const earlier = range
      ? [...rows].filter(([, row]) => row <= Number(range[1])).map(([name]) => name)
      : quoted(targets);
    assert.ok(earlier.length || targets === 'None', 'Unsupported register row ' + line);
    for (const target of earlier) assert.ok(rows.has(target), 'Expected earlier block ' + target);
    for (const name of names) {
      assert.ok(!rows.has(name), 'Duplicate register block ' + name);
      rows.set(name, number);
      allowed.set(name, new Set(earlier));
    }
  }
  assert.ok(allowed.has('bench') && allowed.has('temrax'), 'Missing dependency table');
  allowed.get('bench')!.add('suite-format');
  allowed.set('suite-format', new Set());
  return allowed;
}

function workspace(packages: string) {
  const byName = new Map<string, Component>();
  const byFolder = new Map<string, Component>();
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    const path = join(packages, entry.name, 'package.json');
    if (!existsSync(path)) continue;
    const component = JSON.parse(readFileSync(path, 'utf8')) as Component;
    assert.ok(!byName.has(component.name), 'Duplicate package ' + component.name);
    assert.equal(
      component.name,
      entry.name === 'cli' ? 'temrax' : '@temrax/' + entry.name,
      'Workspace package name',
    );
    byName.set(component.name, component);
    byFolder.set(entry.name, component);
  }
  return { byName, byFolder };
}

function resolutionCalls(node: Node, visit: (specifier: string) => void) {
  if (isCallExpression(node)) {
    const callee = node.expression.getText().replace(/\s/g, '');
    const arg = node.arguments[0];
    if (
      arg &&
      isStringLiteralLikeNode(arg) &&
      (callee === 'import.meta.resolve' ||
        callee === 'require.resolve' ||
        /^createRequire\(.*\)\.resolve$/.test(callee))
    )
      visit(arg.text);
  }
  node.forEachChild((child) => resolutionCalls(child, visit));
}

export function checkWorkspace(root: string, register: string) {
  const packages = join(root, 'packages');
  const { byName, byFolder } = workspace(packages);
  const allowed = readDirections(register);
  // The release set moves in lockstep; packages outside it keep their own private version.
  assert.equal(
    new Set([...byName.values()].filter((c) => c.private !== true).map((c) => c.version)).size,
    1,
    'Release set versions must match',
  );
  for (const component of byName.values()) {
    const targets = allowed.get(blockName(component.name));
    assert.ok(targets, 'Unknown building block ' + component.name);
    for (const field of fields) {
      for (const [name, pin] of Object.entries(component[field] ?? {})) {
        const target = byName.get(name);
        if (
          !target &&
          !name.startsWith('@temrax/') &&
          name !== 'temrax' &&
          !/^(?:workspace:|link:|file:)|^npm:(?:@temrax\/|temrax@)/.test(pin)
        )
          continue;
        assert.ok(
          target && targets.has(blockName(name)),
          `Forbidden edge ${component.name} -> ${name}`,
        );
        assert.equal(pin, 'workspace:' + target.version, 'Internal pin for ' + name);
      }
    }
  }

  function owner(path: string) {
    // The compiler may give a path in small letters where the file system does not tell them apart.
    const [from, to] =
      process.platform === 'darwin'
        ? [packages, path].map((name) => name.toLowerCase())
        : [packages, path];
    const part = relative(from!, to!).split(sep)[0]!;
    return byFolder.get(part);
  }
  const api = new API({ cwd: root });
  try {
    const config = join(root, 'tsconfig.json');
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config)!;
    for (const path of project.rootFiles) {
      const source = owner(path);
      if (!source || relative(packages, path).split(sep)[1] !== 'src') continue;
      const file = project.program.getSourceFile(path)!;
      const checkReference = (specifier: string, resolved?: string) => {
        const name = specifier.startsWith('@')
          ? specifier.split('/').slice(0, 2).join('/')
          : specifier.split('/')[0]!;
        const target = (resolved ? owner(resolved) : undefined) ?? byName.get(name);
        if (!target) {
          assert.ok(
            !name.startsWith('@temrax/') && name !== 'temrax',
            'Unknown import ' + specifier,
          );
          return;
        }
        if (target === source && (specifier.startsWith('.') || isAbsolute(specifier))) return;
        assert.equal(
          target.name,
          name,
          'Cross-package import must use a public entry: ' + specifier,
        );
        const subpath = '.' + specifier.slice(name.length);
        assert.ok(
          Object.hasOwn(target.exports ?? {}, subpath),
          'Unknown public entry ' + specifier,
        );
        if (source !== target)
          assert.ok(
            source.dependencies?.[name] ||
              source.optionalDependencies?.[name] ||
              source.peerDependencies?.[name],
            `Undeclared import ${source.name} -> ${name}`,
          );
      };
      for (const specifier of file.imports) {
        if (!isStringLiteralLikeNode(specifier)) continue;
        const resolved = project.checker.getSymbolAtLocation(specifier)?.declarations[0]?.path;
        checkReference(specifier.text, resolved);
      }
      resolutionCalls(file, (specifier) =>
        checkReference(
          specifier,
          specifier.startsWith('.') ? resolve(dirname(path), specifier) : undefined,
        ),
      );
    }
  } finally {
    api.close();
  }
}
