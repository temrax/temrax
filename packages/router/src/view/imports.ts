import { posix } from 'node:path';

// Comments and strings can widen the view. Scanning all text keeps regex literals from hiding imports.
export function* importedPackages(path: string, text: string): Iterable<string> {
  for (const [, name] of text.matchAll(/@temrax\/([a-z0-9-]+)/gu)) yield name!;

  const directory = posix.dirname(path);
  for (const match of text.matchAll(/(['"`])\.\.?\//gu)) {
    const start = match.index + 1;
    const end = text.indexOf(match[1]!, start);
    if (end === -1) continue;
    const [root, name] = posix.join(directory, text.slice(start, end)).split('/');
    if (root === 'packages' && name) yield name;
  }
}
