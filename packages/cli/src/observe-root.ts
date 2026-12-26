import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkoutOf } from '@temrax/core/project-files';
import { folderKey } from '@temrax/telemetry';

/**
 * How a folder the command reads from stands, asked of the file system without following a link:
 * `absent`, a real `folder`, or `refused` (a link, a junction, a file or anything else).
 */
export function rootState(
  platform: NodeJS.Platform,
  path: string,
): 'absent' | 'folder' | 'refused' {
  // The spelling is resolved first (a trailing separator or `.` would make the system follow a
  // link of the last name), then the folder must be what the operating system resolves it to: no
  // link, at its own name or among its parents.
  const resolved = resolve(path);
  const stat = lstatSync(resolved, { throwIfNoEntry: false });
  if (stat === undefined) return 'absent';
  if (!stat.isDirectory()) return 'refused';
  let real: string;
  try {
    real = realpathSync.native(resolved);
  } catch {
    return 'refused';
  }
  return folderKey(platform, real) === folderKey(platform, resolved) ? 'folder' : 'refused';
}

export { checkoutOf };

export const insideCheckout = (root: string) => checkoutOf(root) !== null;
