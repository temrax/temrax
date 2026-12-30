// How fresh a stream's store is, read from the namespace itself: the time of the last report a
// collection wrote, and the inbox records not yet in the journal. Every folder passes the
// namespace's real-path check; a missing folder holds nothing, an unreadable one is unknown.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ObservationSettings } from '@temrax/core/observation';
import type { ObservationStream } from '@temrax/schema/observer-event';
import { inboxFilePattern } from './inbox.ts';
import { inboxLevels, namespaceFolder, ObservationPathError, streamLayout } from './layout.ts';

export interface CollectionState {
  /** The UTC time of the newest report of the stream, or `null` when it has none. */
  readonly lastReport: string | null;
  /** The inbox records waiting for the collector, or `null` when the inbox cannot be read. */
  readonly pendingInbox: number | null;
}

// A report's file name is its UTC time without separators: `20301231T235959123Z.json`.
const reportName = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d*)Z\.json$/u;

function names(
  root: string,
  settings: ObservationSettings,
  stream: ObservationStream,
  below: (levels: readonly string[]) => readonly string[],
) {
  const layout = streamLayout(root, settings, stream);
  try {
    // Regular files only, by the entry's own type: a folder or a link is no report and no record.
    return readdirSync(namespaceFolder(layout, below(layout.streamLevels), false), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  } catch (error) {
    if (error instanceof ObservationPathError) return error.code === 'missing' ? [] : null;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return null;
  }
}

function reportTime(name: string) {
  const match = reportName.exec(name);
  if (match === null) return null;
  const [, year, month, day, hour, minute, second, fraction] = match;
  const at = `${year}-${month}-${day}T${hour}:${minute}:${second}${fraction ? `.${fraction}` : ''}Z`;
  // Only a real calendar time names a report: no 25th hour, no 30th of February.
  const date = new Date(`${at.slice(0, 19)}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== at.slice(0, 19))
    return null;
  return at;
}

/** Reports also record refusals. Only a completed collection can date the stored figures. */
export function lastSuccessfulCollection(
  root: string,
  settings: ObservationSettings,
  stream: ObservationStream,
): string | null {
  const layout = streamLayout(root, settings, stream);
  const reports = [...layout.streamLevels, 'reports'];
  const files = names(root, settings, stream, () => reports) ?? [];
  const reportsByTime = files.flatMap((file) => {
    const at = reportTime(file);
    return at ? [{ file, at }] : [];
  });
  for (const { file, at } of reportsByTime.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
    try {
      const folder = namespaceFolder(layout, reports, false);
      const report = JSON.parse(readFileSync(join(folder, file), 'utf8'));
      if (
        report?.run?.collect === 'collected' &&
        report.stream === stream &&
        report.observedAt === at
      )
        return at;
    } catch {
      // A missing, unreadable or incomplete report gives no time.
    }
  }
  return null;
}

/** The stream's last report time and pending inbox records, read without writing anything. */
export function readCollectionState(
  root: string,
  settings: ObservationSettings,
  stream: ObservationStream,
): CollectionState {
  let lastReport: string | null = null;
  for (const name of names(root, settings, stream, (levels) => [...levels, 'reports']) ?? []) {
    const at = reportTime(name);
    if (at === null) continue;
    if (lastReport === null || at > lastReport) lastReport = at;
  }
  const inbox = names(root, settings, stream, () =>
    inboxLevels(streamLayout(root, settings, stream)),
  );
  const hooks = names(root, settings, stream, (levels) => [...levels, 'hooks']);
  return {
    lastReport,
    pendingInbox:
      inbox === null || hooks === null
        ? null
        : inbox.filter((name) => inboxFilePattern.test(name)).length +
          hooks.filter((name) => inboxFilePattern.test(name)).length,
  };
}
