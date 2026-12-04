// Shared-kernel seams of verification evidence (record 0004 decisions 9 to 11, record 0005
// decision 6, record 0008 decisions 3 to 5). Stack adapters and verify both depend on these and
// never on each other; the entry layer supplies the adapters and stores.
import {
  ConfigRefusal,
  evidenceDefaults,
  refsCollide,
  type EffectiveConfig,
  type EvidenceSettings,
} from '@temrax/schema/config';

export { evidenceDefaults } from '@temrax/schema/config';
export type { EvidenceDestination, EvidenceSettings, UnknownPolicy } from '@temrax/schema/config';

/**
 * The evidence settings of an effective configuration; versions 1 to 3 get the defaults. A version 2
 * or 3 project may name an observation namespace whose ref root meets a default evidence ref; it
 * still reads as before, but evidence then refuses `invalid_reference` rather than write into the
 * observation namespace (REQ-VERIFY-021), which version 4 refuses on reading.
 */
export function evidenceSettings(config: EffectiveConfig): EvidenceSettings {
  if (config.schemaVersion === 4) return config.evidence;
  if (config.schemaVersion !== 1) {
    const root = 'refs/temrax/' + config.observation.namespace;
    const { approvalRef, markerRef } = evidenceDefaults.git;
    if (refsCollide(approvalRef, root) || refsCollide(markerRef, root))
      throw new ConfigRefusal('invalid_reference', 'effective');
  }
  return evidenceDefaults;
}
