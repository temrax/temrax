// The non-waiting inbox (REQ-OBS-002, record 0013 decision 1). An emitter filters the record,
// validates it and writes it as one file of its own: a temporary name, then one rename. It takes
// no lock, starts no process, awaits nothing and never throws, so delivery neither waits for
// observation nor fails because of it.
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ObservationSettings } from '@temrax/core/observation';
import { filterEvent, type FilterRefusalReason } from './filter.ts';
import { parseHookRecordV2 } from '@temrax/schema/observer-event';
import {
  ObservationPathError,
  hookLevels,
  inboxLevels,
  namespaceFolder,
  streamLayout,
  type StreamLayout,
} from './layout.ts';

export type EmitOutcome =
  | { readonly status: 'written' }
  | { readonly status: 'refused'; readonly reason: FilterRefusalReason }
  | { readonly status: 'failed' };

export interface Inbox {
  /** Filters, validates and writes one candidate event; returns at once and never throws. */
  emit(candidate: unknown): EmitOutcome;
}

export type InboxSettings = Pick<ObservationSettings, 'namespace' | 'freeText' | 'paths'> & {
  readonly privateAccount?: string;
};

export interface InboxOptions {
  /** Absolute path of the repository root whose namespace receives the records. */
  readonly root: string;
  readonly settings: InboxSettings;
}

/** Inbox file names sort by emission time; the collector reads only names of this form. */
export const inboxFilePattern = /^\d{16}-\d{1,10}-\d{6,}-[0-9a-f]{16}\.json$/u;

let counter = 0;
function inboxFileName(): string {
  counter = (counter + 1) % 1_000_000;
  return `${String(Date.now()).padStart(16, '0')}-${process.pid}-${String(counter).padStart(6, '0')}-${randomBytes(8).toString('hex')}.json`;
}

export function createInbox(options: InboxOptions): Inbox {
  return {
    emit(candidate: unknown): EmitOutcome {
      try {
        const { root, settings } = options;
        const outcome = filterEvent(candidate, settings);
        if (outcome.status === 'refused') return outcome;
        const layout = streamLayout(root, settings, outcome.event.stream);
        const folder = namespaceFolder(layout, inboxLevels(layout), true);
        publish(folder, outcome.line);
        return { status: 'written' };
      } catch {
        return { status: 'failed' };
      }
    },
  };
}

function publish(folder: string, line: string): void {
  const name = inboxFileName();
  const temporary = join(folder, `.${name}.tmp`);
  try {
    writeFileSync(temporary, line + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, join(folder, name));
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Temporary names are never collected.
    }
    throw error;
  }
}

/** Staging contains only projected markers. The regular inbox holds validated events. */
export function publishHook(layout: StreamLayout, text: string): void {
  const marker = parseHookRecordV2(text);
  publish(namespaceFolder(layout, hookLevels(layout), true), JSON.stringify(marker));
}

export function hookFolder(layout: StreamLayout): string | null {
  try {
    return namespaceFolder(layout, hookLevels(layout), false);
  } catch (error) {
    if (error instanceof ObservationPathError && error.code === 'missing') return null;
    throw error;
  }
}
