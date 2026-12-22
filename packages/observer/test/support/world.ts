// A throw-away repository root below the test's own temporary folder, and invented events.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { observationDefaults, type ObservationSettings } from '@temrax/core/observation';
import type { ObservationStream } from '@temrax/schema/observer-event';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { sha256 } from '../../src/digest.ts';
import {
  collect,
  createInbox,
  openDestination,
  streamLayout,
  type CollectOptions,
  type CollectResult,
  type JournalDestination,
} from '../../src/index.ts';

export const settings = (overrides: Partial<ObservationSettings> = {}): ObservationSettings => ({
  ...observationDefaults,
  ...overrides,
});

export function git(root: string, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return execFileSync(testGit, args, {
    cwd: root,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Toy Author',
      GIT_AUTHOR_EMAIL: 'toy@example.invalid',
      GIT_COMMITTER_NAME: 'Toy Author',
      GIT_COMMITTER_EMAIL: 'toy@example.invalid',
    },
    encoding: 'utf8',
    windowsHide: true,
  });
}

/** A temporary repository root with one commit on a branch, removed after the test. */
export function world(t: TestContext, { repository = true } = {}): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-observer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (repository) {
    git(root, 'init', '--quiet', '--initial-branch=toy-main');
    git(root, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'toy start');
  }
  return root;
}

let serial = 0;
/** A valid intervention event; every call gets its own event id unless one is given. */
export function intervention(
  overrides: {
    eventId?: string;
    stream?: ObservationStream;
    note?: unknown;
    session?: unknown;
    count?: number;
    observedAt?: string;
  } = {},
): Record<string, unknown> {
  const payload: Record<string, unknown> = { class: 'clarification', count: overrides.count ?? 2 };
  if (Object.hasOwn(overrides, 'note')) payload.note = overrides.note;
  const context: Record<string, unknown> = {
    delivery: 'TOY.1',
    cut: 'TOY-CUT',
    run: 'toy-run-1',
    role: 'toy-role',
    client: 'toy-client',
  };
  if (Object.hasOwn(overrides, 'session')) context.session = overrides.session;
  return {
    schemaVersion: 1,
    kind: 'intervention',
    eventId: overrides.eventId ?? sha256(`toy-event-${++serial}`),
    occurredAt: '2026-01-02T03:04:05.123Z',
    observedAt: overrides.observedAt ?? '2026-01-02T03:04:06Z',
    stream: overrides.stream ?? 'operational',
    source: { adapter: 'toy-adapter', adapterVersion: 1, formatVersion: '1' },
    context,
    payload,
  };
}

export function usage(eventId?: string): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'usage',
    eventId: eventId ?? sha256(`toy-usage-${++serial}`),
    occurredAt: null,
    observedAt: '2026-01-02T03:04:06Z',
    stream: 'operational',
    source: { adapter: 'toy-adapter', adapterVersion: 1, formatVersion: '1' },
    context: { run: 'toy-run-1' },
    payload: {
      provider: 'toy-provider',
      model: 'toy-model-1',
      billing: null,
      tokens: { input: 10, cachedInput: null, cacheWrite: null, output: 2, reasoning: null },
    },
  };
}

export interface Observation {
  readonly root: string;
  readonly settings: ObservationSettings;
  readonly stream: ObservationStream;
  destination: JournalDestination;
  emit(candidate: unknown): ReturnType<ReturnType<typeof createInbox>['emit']>;
  collect(
    extra?: Partial<Pick<CollectOptions, 'clock' | 'staleLockAfterMs' | 'readable'>>,
  ): Promise<CollectResult>;
  inbox(): string;
  streamFolder(): string;
}

/** Inbox, destination and collector of one stream over a world. */
export function observation(
  root: string,
  overrides: Partial<ObservationSettings> = {},
  stream: ObservationStream = 'operational',
): Observation {
  const chosen = settings(overrides);
  const layout = streamLayout(root, chosen, stream);
  const inbox = createInbox({ root, settings: chosen });
  const self: Observation = {
    root,
    settings: chosen,
    stream,
    destination: openDestination(layout, chosen.destination),
    emit: (candidate) => inbox.emit(candidate),
    collect: (extra = {}) =>
      collect({ root, settings: chosen, stream, destination: self.destination, ...extra }),
    streamFolder: () => join(root, '.temrax', chosen.namespace, stream),
    inbox: () => join(root, '.temrax', chosen.namespace, stream, 'inbox'),
  };
  return self;
}

/** Every file name and byte below a folder (names relative to it), as one text. */
export function allBytes(folder: string): string {
  let text = '';
  const visit = (path: string, name: string) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    text += `${name}\n`;
    if (stat.isDirectory())
      for (const child of readdirSync(path)) visit(join(path, child), `${name}/${child}`);
    else text += `${readFileSync(path, 'utf8')}\n`;
  };
  visit(folder, '.');
  return text;
}

/**
 * Every object of a repository as text: blobs, commits and tags as their bytes read as UTF-8, a tree
 * as one line per entry (mode and name, then the entry's id in hex). A tree holds its entry ids as
 * raw bytes; read as text, those bytes form short strings by chance (`~/` in about one random id
 * of 1,700), which a search for excluded strings would take for a leak.
 */
export function objectsText(root: string): string {
  const batch = execFileSync(testGit, ['cat-file', '--batch-all-objects', '--batch'], {
    cwd: root,
  });
  let text = '';
  let at = 0;
  while (at < batch.length) {
    const end = batch.indexOf(10, at);
    const [id, type, size] = batch.subarray(at, end).toString('latin1').split(' ');
    const body = batch.subarray(end + 1, end + 1 + Number(size));
    text += `${id} ${type}\n`;
    if (type === 'tree') {
      const width = id!.length / 2;
      for (let entry = 0; entry < body.length;) {
        const nul = body.indexOf(0, entry);
        text += `${body.subarray(entry, nul).toString('utf8')} ${body.subarray(nul + 1, nul + 1 + width).toString('hex')}\n`;
        entry = nul + 1 + width;
      }
    } else text += `${body.toString('utf8')}\n`;
    at = end + 1 + body.length + 1;
  }
  return text;
}

export const inboxFiles = (folder: string): string[] =>
  statSync(folder, { throwIfNoEntry: false })
    ? readdirSync(folder).filter((name) => !name.startsWith('.'))
    : [];
