// Shared-kernel seams of verification evidence (record 0004 decisions 9 to 11, record 0005
// decision 6, record 0008 decisions 3 to 5). Stack adapters and verify both depend on these and
// never on each other; the entry layer supplies the adapters and stores.
import {
  evidenceDefaults,
  type EffectiveConfig,
  type EvidenceSettings,
} from '@temrax/schema/config';

export { evidenceDefaults } from '@temrax/schema/config';
export type { EvidenceDestination, EvidenceSettings, UnknownPolicy } from '@temrax/schema/config';

/** The evidence settings of an effective configuration; versions 1 to 3 get the defaults. */
export function evidenceSettings(config: EffectiveConfig): EvidenceSettings {
  return config.schemaVersion === 4 ? config.evidence : evidenceDefaults;
}
