// With which models a client session answered, read from the client's own record. Only the names of
// the models are taken. `temrax observe` reads the same files strictly, to count tokens; here a line
// it cannot count still says which model wrote.
import { lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { TelemetryFile } from '@temrax/core/observation';
import {
  callingSession,
  fileSession,
  openRecordFile,
  textLines,
  type SessionMark,
} from '@temrax/telemetry';
import { claudeProjectsDir } from './claude-config.ts';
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

export interface SessionModels {
  /** Every model name read from the session and its helpers, even when part of the record is missing. */
  readonly models: readonly string[];
  /** Whether the parent record and every readable helper named all of their models cleanly. */
  readonly complete: boolean;
}

// Claude Code writes an answer of its own under this name, such as one about a lost connection.
const NO_MODEL = '<synthetic>';
// Antigravity writes the effort behind the name.
const EFFORT = /-(?:low|medium|high|xhigh|max)$/u;

/** Model names declared on advisor or non-primary iterations inside a Claude Code assistant message. */
function claudeIterationModels(iterations: unknown): Models {
  if (iterations === undefined || iterations === null) return [];
  if (!Array.isArray(iterations)) return [undefined];
  return iterations.flatMap((own) => {
    if (typeof own !== 'object' || own === null) return [undefined];
    const entry = own as Line;
    if (entry.type === 'message' && entry.model === undefined) return [];
    return [entry.model];
  });
}

const modelsOfLine: Readonly<Record<SessionMark['client'], (line: Line) => Models>> = {
  'claude-code': ({ type, message }) =>
    type === 'assistant'
      ? [
          message?.model,
          // The advisor answers inside a message with a model of its own.
          ...claudeIterationModels(message?.usage?.iterations),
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

/** The names in one record, and whether every line and answer in it could be read. */
function namesIn(
  record: TelemetryFile,
  models: (line: Line) => Models,
  allowOpenTail = false,
): { readonly names: readonly string[]; readonly complete: boolean } {
  const names: string[] = [];
  let complete = true;
  for (const { text, ended } of textLines(record)) {
    if (text !== null && text.trim() === '') continue;
    let line: unknown = null;
    try {
      if (text !== null) line = JSON.parse(text);
    } catch {
      // Only the live calling session's own record may still be flushing its last line.
      if (allowOpenTail && !ended) continue;
    }
    if (typeof line !== 'object' || line === null) {
      complete = false;
      continue;
    }
    for (const name of models(line)) {
      if (typeof name !== 'string' || name === '') complete = false;
      else if (name !== NO_MODEL) names.push(name);
    }
  }
  return { names, complete };
}

const isFolder = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

type SessionRecord =
  | { readonly root: string; readonly path: string; readonly isParent: boolean }
  | { readonly incomplete: true };

/** The files of a Codex thread and of the threads it started, regardless of filename sort order. */
function* rollouts(host: Host, session: string): Generator<SessionRecord> {
  const files: { readonly root: string; readonly path: string; readonly name: string }[] = [];
  for (const root of ['sessions', 'archived_sessions']
    .map((name) => join(host.home, '.codex', name))
    .filter(isFolder))
    for (const { path, kind } of entriesBelow(root, (name) => ROLLOUT_FILE.test(name)))
      if (kind === 'file') files.push({ root, path, name: basename(path) });
      else yield { incomplete: true };
  files.sort((a, b) => (a.name < b.name ? -1 : 1));
  const own = new Set([session]);
  const parents: { readonly root: string; readonly path: string }[] = [];
  const candidates: {
    readonly root: string;
    readonly path: string;
    readonly id: string;
    readonly parent: string | null;
  }[] = [];
  for (const { root, path, name } of files) {
    const id = fileSession('codex', name);
    if (id === null) continue;
    if (id === session) {
      parents.push({ root, path });
      continue;
    }
    let start: ReturnType<typeof rolloutStart>;
    try {
      start = reading(root, path, rolloutStart);
    } catch {
      yield { incomplete: true };
      continue;
    }
    // It may be a helper, unless it has no line at all yet.
    if (!start.isRead && lstatSync(path).size > 0) {
      yield { incomplete: true };
      continue;
    }
    candidates.push({ root, path, id, parent: start.parent });
  }
  const matched = new Set<number>();
  let grew = true;
  while (grew) {
    grew = false;
    for (let index = 0; index < candidates.length; index += 1) {
      if (matched.has(index)) continue;
      const entry = candidates[index]!;
      if (entry.parent !== null && own.has(entry.parent)) {
        matched.add(index);
        own.add(entry.id);
        grew = true;
      }
    }
  }
  for (const { root, path } of parents) yield { root, path, isParent: true };
  for (let index = 0; index < candidates.length; index += 1)
    if (matched.has(index))
      yield { root: candidates[index]!.root, path: candidates[index]!.path, isParent: false };
}

/**
 * The models a session and its helpers answered with, keeping every known model even when the parent
 * transcript is missing or a line leaves a model unnamed.
 */
export function readSessionModels(host: Host, session: Session): SessionModels {
  const caller = callingSession(host.environment);
  const isLiveCaller =
    caller !== null && caller.client === session.client && caller.session === session.session;
  const names = new Set<string>();
  let complete = true;
  let hasParent = false;
  let parentModels = 0;

  const inspect = (root: string, path: string, isParent: boolean) => {
    try {
      const own = reading(root, path, (record) =>
        namesIn(record, modelsOfLine[session.client], isLiveCaller && isParent),
      );
      for (const name of own.names) names.add(name);
      if (!own.complete) complete = false;
      if (isParent) {
        hasParent = true;
        parentModels += own.names.length;
      }
      return true;
    } catch {
      // A record that cannot be read may name another model, but it does not erase known ones.
      complete = false;
      return false;
    }
  };

  try {
    if (session.client === 'codex') {
      for (const entry of rollouts(host, session.session))
        if ('incomplete' in entry) complete = false;
        else inspect(entry.root, entry.path, entry.isParent);
    } else if (session.client === 'antigravity') {
      for (const root of markedConversations(host, new Set([session.session])))
        inspect(root, join(root, '.system_generated', 'logs', 'transcript.jsonl'), true);
    } else {
      const root = claudeProjectsDir(host);
      if (isFolder(root)) {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const project = join(root, entry.name);
          let sawParent = false;
          let sawHelper = false;
          for (const { path } of markedEntries(project, (name) => name === session.session)) {
            const isParent = dirname(path) === project && path.endsWith('.jsonl');
            if (isParent) sawParent = inspect(root, path, true) || sawParent;
            else {
              sawHelper = true;
              inspect(root, path, false);
            }
          }
          if (sawHelper && !sawParent) complete = false;
        }
      }
    }
  } catch {
    complete = false;
  }

  return {
    models: [...names],
    complete: complete && hasParent && parentModels > 0 && names.size > 0,
  };
}

/** The models a session and its helpers answered with, or `null` when a record leaves one open. */
export function sessionModels(host: Host, session: Session): string[] | null {
  const { models, complete } = readSessionModels(host, session);
  return complete ? [...models] : null;
}
