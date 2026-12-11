// A pnpm lockfile, version 9, for a test's invented project: each stand-in package the project's
// files hold below a `node_modules` folder is declared by the importer that folder belongs to (the
// root `.` or a workspace folder), with its manifest's version and an invented integrity.
import { createHash } from 'node:crypto';

const manifestPath = /^(?:(.+)\/)?node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/u;

/** An integrity in pnpm's form, invented from the package and its version. */
export function integrityOf(name: string, version: string): string {
  return `sha512-${createHash('sha512').update(`${name}@${version}`).digest('base64')}`;
}

const key = (text: string) => (text.startsWith('@') ? `'${text}'` : text);

/** The lockfile text of the stand-in packages in `files` (paths relative to the root, with `/`). */
export function lockfileOf(files: Readonly<Record<string, string>>): string {
  const importers = new Map<string, Map<string, string>>([['.', new Map()]]);
  const packages = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) {
    const match = manifestPath.exec(path);
    if (match === null || match[1]?.includes('node_modules')) continue;
    const importer = match[1] ?? '.';
    const name = match[2]!;
    const version = (JSON.parse(text) as { version: string }).version;
    if (!importers.has(importer)) importers.set(importer, new Map());
    importers.get(importer)!.set(name, version);
    packages.set(`${name}@${version}`, integrityOf(name, version));
  }
  const lines = [
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: true',
    '  excludeLinksFromLockfile: false',
    '',
    'importers:',
  ];
  for (const [importer, declared] of [...importers].sort(([a], [b]) => (a < b ? -1 : 1))) {
    lines.push('');
    if (declared.size === 0) {
      lines.push(`  ${key(importer)}: {}`);
      continue;
    }
    lines.push(`  ${key(importer)}:`, '    devDependencies:');
    for (const [name, version] of [...declared].sort(([a], [b]) => (a < b ? -1 : 1)))
      lines.push(
        `      ${key(name)}:`,
        `        specifier: ${version}`,
        `        version: ${version}`,
      );
  }
  lines.push('', 'packages:');
  for (const [entry, integrity] of [...packages].sort(([a], [b]) => (a < b ? -1 : 1)))
    lines.push(
      '',
      `  ${key(entry)}:`,
      `    resolution: {integrity: ${integrity}}`,
      '    hasBin: true',
    );
  lines.push('', 'snapshots:');
  for (const entry of [...packages.keys()].sort()) lines.push('', `  ${key(entry)}: {}`);
  return lines.join('\n') + '\n';
}
