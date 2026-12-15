import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { parseResult, ResultRefusal, type Result } from '@temrax/schema';
import { gapLine, type RecordFrame } from './event-line.ts';
import { readJsonObject, schemaVersionOf, sha256, TelemetryRecordRefusal } from './record.ts';

const adapter = 'router-probe-gate';
const adapterVersion = 1;
const maximumResultBytes = 1024 * 1024;
// The channels that start a command-line client; the router runs its read-profile probe before the
// first start of each of them in a job.
const CLI_CHANNELS: ReadonlySet<Result['attempts'][number]['channel']> = new Set([
  'claude-cli',
  'codex-cli',
]);

/**
 * The probe gates a result shows: one per command-line channel among its attempts, and one more
 * when the job stopped at a failed probe (that probe's client never started, so no attempt names
 * it). Result version 1 records no probe cost, so each is a cost gap.
 */
export function probeGates(result: Result): number {
  if (result.schemaVersion === 3) return 0;
  const started = new Set(
    result.attempts
      .map((attempt) => attempt.channel)
      .filter((channel) => CLI_CHANNELS.has(channel)),
  );
  const failed = result.status === 'blocked' && result.cause === 'probe_failed' ? 1 : 0;
  return started.size + failed;
}

function decodeProbeGates(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion !== '1' && formatVersion !== '3') throw new TelemetryRecordRefusal();
  const { text } = readJsonObject(record, maximumResultBytes);
  let result: Result;
  try {
    result = parseResult(text);
  } catch (error) {
    if (error instanceof ResultRefusal) throw new TelemetryRecordRefusal();
    throw error;
  }
  if (String(result.schemaVersion) !== formatVersion) throw new TelemetryRecordRefusal();
  const gates = probeGates(result);
  if (gates === 0) return [];
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: sha256(record.bytes),
    telemetry,
    client: 'router',
  };
  return [
    gapLine(frame, 'probe-gate', { dimension: 'cost', reason: 'missing_cost', records: gates }),
  ];
}

/**
 * The cost of the router's read-profile probe gates (record 0006 and the router's launcher
 * contract): result schema version 1 has no field for it, so every probe gate a result shows is a
 * gap `cost`/`missing_cost` (records = the number of gates), never zero. A result without a probe
 * gate gives no event. Same record, bound and versions as `routerResultSource`.
 */
export const routerProbeGateSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['1', '3']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, maximumResultBytes)),
  decode: decodeProbeGates,
});
