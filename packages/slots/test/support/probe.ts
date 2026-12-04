import '../../../supervisor/test/support/helper-store.ts';
import { identityProbe, type IdentityProbe } from '@temrax/supervisor/host';

let shared: IdentityProbe | undefined;

/**
 * The host's real identity probe, one per test file; on Windows its helper comes from the test
 * process's own helper store.
 */
export function realProbe(): IdentityProbe {
  return (shared ??= identityProbe());
}
