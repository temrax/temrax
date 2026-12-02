// Shared-kernel seams of observation (record 0005 decision 6, record 0013 decisions 3, 5 and 9).
// Telemetry adapters and the observer both depend on these and never on each other.
import {
  ConfigRefusal,
  observationVariablePrefix,
  type EffectiveConfig,
  type ObservationDestinationKind,
  type ObservationSettings,
} from '@temrax/schema/config';
import type { EventContext, ObservationStream } from '@temrax/schema/observer-event';
import { observationDefaults } from './config.ts';

export { observationDefaults } from './config.ts';
export { observationVariablePrefix } from '@temrax/schema/config';
export type { ObservationDestinationKind, ObservationSettings } from '@temrax/schema/config';

/** One raw record of an external telemetry format, as the entry layer read it. */
export interface TelemetryRecord {
  readonly bytes: Uint8Array;
}
export interface TelemetryContext {
  readonly stream: ObservationStream;
  /** UTC time at which the observer read the record. */
  readonly observedAt: string;
  readonly context: EventContext;
}
/**
 * A versioned telemetry adapter (REQ-OBS-005, REQ-CORE-011). The caller first asks for the format
 * version and compares it exactly with `formatVersions`; only a listed version is decoded. An
 * unobservable or unlisted version, a throwing decoder and every line `parseObserverEvent`
 * refuses become a `gap` event, never a zero and never a block.
 */
export interface TelemetrySource {
  /** Fixed English identifier, for example `router-result`. */
  readonly adapter: string;
  readonly adapterVersion: number;
  /** Exact external format versions this adapter decodes; no ranges, no normalisation. */
  readonly formatVersions: readonly string[];
  observeVersion(record: TelemetryRecord): string | null;
  /** Returns observer events of schema version 1 as JSON text, one line per event. */
  decode(record: TelemetryRecord, formatVersion: string, context: TelemetryContext): string[];
}
/**
 * A replaceable storage destination of the append-only journal (REQ-OBS-002, REQ-OBS-007, record
 * 0008 decisions 2 and 8). The collector owns it; it resumes by reading every line and continuing
 * after the last valid sequence. There is no update and no delete.
 */
export interface ObservationDestination {
  readonly kind: ObservationDestinationKind;
  readonly namespace: ObservationNamespace;
  /** Appends one journal entry line; earlier lines stay byte-identical. */
  append(line: string): Promise<void>;
  /** Raw lines in journal order; the reader validates each with `parseJournalEntry`. */
  lines(): AsyncIterable<string>;
}

export interface NamespaceLocation {
  /** Git refs below this prefix belong to observation. */
  readonly refPrefix: string;
  /** Repository-relative POSIX directory below which observation files live. */
  readonly fileRoot: string;
}
/** What verification excludes from evidence without hard-coding paths or prefixes. */
export interface ObservationNamespace extends NamespaceLocation {
  readonly name: string;
  /** Environment variables with this prefix belong to observation. */
  readonly variablePrefix: string;
  /** Each stream has its own location below the namespace (REQ-OBS-012). */
  readonly streams: Readonly<Record<ObservationStream, NamespaceLocation>>;
}

const namespacePattern = /^(?=.{1,32}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/**
 * The observation settings of an effective configuration. Version 1 has no observation section and
 * keeps its meaning; its observer uses the defaults unless a credential name lies in the
 * observation variable prefix, which version 2 already refuses.
 */
export function observationSettings(config: EffectiveConfig): ObservationSettings {
  if (config.schemaVersion === 2) return config.observation;
  const names = [
    ...config.credentials.names.map((credential) => credential.name),
    ...config.models.flatMap((model) => model.credentialName ?? []),
  ];
  if (names.some((name) => name.startsWith(observationVariablePrefix)))
    throw new ConfigRefusal('invalid_reference', 'effective');
  return observationDefaults;
}

/** Declares the namespace (record 0013 decision 3); a pure function of the settings. */
export function observationNamespace(
  settings: Pick<ObservationSettings, 'namespace'>,
): ObservationNamespace {
  const name = settings.namespace;
  if (typeof name !== 'string' || !namespacePattern.test(name))
    throw new ConfigRefusal('invalid_document', 'effective');
  const location = (suffix: string): NamespaceLocation => ({
    refPrefix: `refs/temrax/${name}/${suffix}`,
    fileRoot: `.temrax/${name}/${suffix}`,
  });
  return Object.freeze({
    name,
    ...location(''),
    variablePrefix: `${observationVariablePrefix}${name.toUpperCase().replaceAll('-', '_')}_`,
    streams: Object.freeze({
      operational: Object.freeze(location('operational/')),
      evaluation: Object.freeze(location('evaluation/')),
    }),
  });
}
