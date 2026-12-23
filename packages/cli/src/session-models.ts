// With which models a client session answered, read from the client's own record. Only the names of
// the models are taken. `temrax observe` reads the same files strictly, to count tokens; here a line
// it cannot count still says which model wrote.
import { lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileSession, openRecordFile, readRecordFile, type SessionMark } from '@temrax/telemetry';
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

// A session of several days with pictures in it has grown beyond 100 MB.
const RECORD_BYTES = 256 * 1024 * 1024;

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

/** The names in one record, or `null` when an answer in it names none. */
function namesIn(bytes: Uint8Array, models: (line: Line) => Models): string[] | null {
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
  const names: string[] = [];
  for (const [index, text] of lines.entries()) {
    if (text.trim() === '') continue;
    let line: unknown;
    try {
      line = JSON.parse(text);
    } catch {
      // The client that calls this command is still writing its last line.
      if (index === lines.length - 1) continue;
      return null;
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

/** The thread that started the one of this rollout. */
function parentOf(root: string, path: string): string | null {
  const record = openRecordFile(root, path);
  try {
    return rolloutStart(record).parent;
  } finally {
    record.close();
  }
}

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
      const parent = parentOf(root, path);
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
      const { bytes } = readRecordFile(root, path, RECORD_BYTES);
      const own = namesIn(bytes, modelsOfLine[session.client]);
      if (own === null) return null;
      for (const name of own) names.add(name);
    }
  } catch {
    // A record that cannot be read may name another model.
    return null;
  }
  return names.size === 0 ? null : [...names];
}
