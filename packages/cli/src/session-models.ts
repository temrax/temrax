// With which models a client session answered, read from the client's own record. Only the names of
// the models are taken. `temrax observe` reads the same files strictly, to count tokens; here a line
// it cannot count still says which model wrote.
import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { TelemetryFile } from '@temrax/core/observation';
import { fileSession, openRecordFile, textLines, type SessionMark } from '@temrax/telemetry';
import type { Host } from './host.ts';
import {
  entriesBelow,
  markedConversations,
  markedEntries,
  ROLLOUT_FILE,
  rolloutStart,
} from './observe.ts';

type Session = Pick<SessionMark, 'client' | 'session'>;
type Line = Record<string, any>;
/** What a line says: nothing about an answer, or the models of one. */
type Models = readonly unknown[];

// Claude Code writes an answer of its own under this name, such as one about a lost connection.
const NO_MODEL = '<synthetic>';
// Antigravity writes the effort behind the name.
const EFFORT = /-(?:low|medium|high|xhigh|max)$/u;

const modelsOfLine: Readonly<Record<SessionMark['client'], (line: Line) => Models>> = {
  'claude-code': ({ type, message }) =>
    type === 'assistant'
      ? [
          message?.model,
          // The advisor answers inside a message with a model of its own.
          ...[message?.usage?.iterations ?? []].flat().flatMap((own) => own?.model ?? []),
        ]
      : [],
  codex: ({ type, payload }) => (type === 'turn_context' ? [payload?.model] : []),
  antigravity: ({ type, model }) =>
    type === 'PLANNER_RESPONSE'
      ? [typeof model === 'string' ? model.replace(EFFORT, '') : undefined]
      : [],
};

/** Opens a record for one reading, whatever its size. */
function reading<T>(root: string, path: string, read: (record: TelemetryFile) => T): T {
  const record = openRecordFile(root, path);
  try {
    return read(record);
  } finally {
    record.close();
  }
}

/** The names in one record, or `null` when an answer in it names none. */
function namesIn(record: TelemetryFile, models: (line: Line) => Models): string[] | null {
  const names: string[] = [];
  for (const { text, ended } of textLines(record)) {
    if (text !== null && text.trim() === '') continue;
    let line: unknown = null;
    try {
      if (text !== null) line = JSON.parse(text);
    } catch {
      // The client that calls this command is still writing its last line.
      if (!ended) continue;
    }
    if (typeof line !== 'object' || line === null) return null;
    for (const name of models(line)) {
      if (typeof name !== 'string' || name === '') return null;
      if (name !== NO_MODEL) names.push(name);
    }
  }
  return names;
}

const isFolder = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** The files of a Codex thread and of the threads it started, which have names of their own. */
function* rollouts(host: Host, session: string) {
  const files = ['sessions', 'archived_sessions']
    .map((name) => join(host.home, '.codex', name))
    .filter(isFolder)
    .flatMap((root) =>
      [...entriesBelow(root, (name) => ROLLOUT_FILE.test(name))].flatMap(({ path, kind }) =>
        kind === 'file' ? [{ root, path, name: basename(path) }] : [],
      ),
    )
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const own = new Set([session]);
  let begun = false;
  // A name begins with the time, so a helper stands behind the thread that started it.
  for (const { root, path, name } of files) {
    const id = fileSession('codex', name);
    if (id !== null && own.has(id)) {
      begun = true;
      yield { root, path };
    } else if (begun && id !== null) {
      const { parent, isRead } = reading(root, path, rolloutStart);
      // It may be a helper, unless it has no line at all yet.
      if (!isRead && lstatSync(path).size > 0) throw new Error('unknown-start');
      if (parent === null || !own.has(parent)) continue;
      own.add(id);
      yield { root, path };
    }
  }
}

function* recordsOf(host: Host, { client, session }: Session) {
  if (client === 'codex') yield* rollouts(host, session);
  else if (client === 'antigravity')
    for (const root of markedConversations(host, new Set([session])))
      yield { root, path: join(root, '.system_generated', 'logs', 'transcript.jsonl') };
  else {
    const root = join(host.home, '.claude', 'projects');
    if (!isFolder(root)) return;
    for (const entry of readdirSync(root, { withFileTypes: true }))
      if (entry.isDirectory())
        for (const { path } of markedEntries(join(root, entry.name), (name) => name === session))
          yield { root, path };
  }
}

/** The models a session and its helpers answered with, or `null` when a record leaves one open. */
export function sessionModels(host: Host, session: Session): string[] | null {
  const names = new Set<string>();
  try {
    for (const { root, path } of recordsOf(host, session)) {
      const own = reading(root, path, (record) => namesIn(record, modelsOfLine[session.client]));
      if (own === null) return null;
      for (const name of own) names.add(name);
    }
  } catch {
    // A record that cannot be read may name another model.
    return null;
  }
  return names.size === 0 ? null : [...names];
}
