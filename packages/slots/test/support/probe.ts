import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { identityProbe, type IdentityProbe } from '@temrax/supervisor/host';
import { ownedFolder } from './folder.ts';

let shared: { probe: IdentityProbe; folder: string } | undefined;

/**
 * The host's real identity probe, its Windows helper built once per test file in a folder of the
 * file's own; the folder goes when the process exits.
 */
export function realProbe(): IdentityProbe {
  if (shared === undefined) {
    const folder = ownedFolder('temrax-slots-identity-');
    process.once('exit', () => rmSync(folder, { recursive: true, force: true }));
    shared = { probe: identityProbe(join(folder, 'helper')), folder };
  }
  return shared.probe;
}
