// A change of release metadata must be reproducible from the protected parent.
// This file uses only Node so the planner can read Git objects before installation.
type ReadGit = (args: string[]) => Promise<string>;
type Manifest = {
  name: string;
  version: string;
  private?: boolean;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

export function patchAfter(before: string, next: string) {
  const pattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  const a = pattern.exec(before),
    b = pattern.exec(next);
  return !!a && !!b && a[1] === b[1] && a[2] === b[2] && BigInt(b[3]!) > BigInt(a[3]!);
}

const manifestPath = /^packages\/[a-z0-9-]+\/package\.json$/;
const cli = 'packages/cli/package.json';
const lock = 'pnpm-lock.yaml';
const notes = 'CHANGELOG.md';

function newSection(before: string, after: string, version: string) {
  const at = before.search(/^## /m);
  if (at < 0 || !after.startsWith(before.slice(0, at)) || !after.endsWith(before.slice(at)))
    return false;
  const added = after.slice(at, at + after.length - before.length);
  const heading = '## ' + version + '\n';
  return (
    added.startsWith(heading) &&
    added.endsWith('\n\n') &&
    !!added.slice(heading.length).trim() &&
    !/^## /m.test(added.slice(heading.length)) &&
    !before.includes(heading)
  );
}

// Only modified ordinary files, never a rename, mode change, symlink or deletion.
async function modifications(read: ReadGit, base: string, head: string) {
  const raw = await read([
    'diff-tree',
    '--no-commit-id',
    '--no-renames',
    '--no-ext-diff',
    '--raw',
    '--no-abbrev',
    '-r',
    '-z',
    base,
    head,
    '--',
  ]);
  const fields = raw.split('\0');
  const files = new Set<string>();
  if (fields.pop() !== '' || fields.length % 2) return null;
  for (let i = 0; i < fields.length; i += 2) {
    const path = fields[i + 1]!;
    if (
      !/^:100644 100644 [a-f0-9]{40} [a-f0-9]{40} M$/.test(fields[i]!) ||
      (!manifestPath.test(path) && ![notes, lock, 'README.md'].includes(path)) ||
      files.has(path)
    )
      return null;
    files.add(path);
  }
  return files.has(cli) && files.has(lock) && files.has(notes) ? files : null;
}

export async function versionDiff(
  read: ReadGit,
  base: string,
  head: string,
): Promise<string | null> {
  if (![base, head].every((id) => /^[0-9a-f]{40}$/.test(id))) return null;
  try {
    const changed = await modifications(read, base, head);
    if (!changed) return null;
    const blob = (rev: string, file: string) => read(['cat-file', 'blob', rev + ':' + file]);
    const nextCli = await blob(head, cli);
    const version: string = JSON.parse(nextCli).version;
    const paths = (await read(['ls-tree', '-rz', '--name-only', base, '--', 'packages']))
      .split('\0')
      .filter((p) => /^packages\/[^/]+\/package\.json$/.test(p));
    const manifests = new Map<string, Manifest>();
    const names = new Set<string>();
    for (const path of paths) {
      if (!manifestPath.test(path)) return null;
      const text = await blob(base, path);
      const m: Manifest = JSON.parse(text);
      if (JSON.stringify(m, null, 2) + '\n' !== text) return null;
      manifests.set(path, m);
      if (m.private !== true) {
        if (names.has(m.name)) return null;
        names.add(m.name);
      }
    }
    const old = manifests.get(cli)?.version;
    if (
      !old ||
      typeof version !== 'string' ||
      !patchAfter(old, version) ||
      manifests.get(cli)?.name !== 'temrax' ||
      names.size !== 25
    )
      return null;
    let pins = 0;
    for (const [path, m] of manifests) {
      const previous = JSON.stringify(m, null, 2) + '\n';
      if (!m.private) {
        if (m.version !== old) return null;
        m.version = version;
      }
      for (const deps of [m.dependencies, m.optionalDependencies, m.devDependencies]) {
        if (!deps) continue;
        for (const [name, value] of Object.entries(deps)) {
          if (!names.has(name)) continue;
          if (value !== 'workspace:' + old) return null;
          deps[name] = 'workspace:' + version;
          pins++;
        }
      }
      const expected = JSON.stringify(m, null, 2) + '\n';
      if (
        changed.delete(path)
          ? (path === cli ? nextCli : await blob(head, path)) !== expected
          : expected !== previous
      )
        return null;
    }
    const prior = await blob(base, lock);
    let specs = 0;
    const expected = prior.replace(
      /^        specifier: workspace:([0-9.]+)$/gm,
      (line: string, v: string) => {
        if (v !== old) return line;
        specs++;
        return '        specifier: workspace:' + version;
      },
    );
    if (!pins || pins !== specs || (await blob(head, lock)) !== expected) return null;
    if (!newSection(await blob(base, notes), await blob(head, notes), version)) return null;
    changed.delete(lock);
    changed.delete(notes);
    if (changed.delete('README.md')) {
      const readme = (await blob(base, 'README.md'))
        .replaceAll(old, version)
        .replace(
          'CHANGELOG.md#' + old.replaceAll('.', ''),
          'CHANGELOG.md#' + version.replaceAll('.', ''),
        );
      if ((await blob(head, 'README.md')) !== readme) return null;
    }
    return changed.size === 0 ? version : null;
  } catch {
    // Missing objects, ambiguous text and parse failures retain the normal checks.
    return null;
  }
}
