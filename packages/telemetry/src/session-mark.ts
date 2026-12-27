// Loaded on each commit of this repository (scripts/mark-session.ts), so it draws in no schema.
import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TelemetryRecord } from '@temrax/core/observation';
import {
  isPlainObject,
  isUtcTimestamp,
  pseudonym,
  readJsonObject,
  sha256,
  TelemetryRecordRefusal,
} from './record.ts';

// A session has one pseudonym in its file, in a hook record and in a mark.
export const claudeSessionPseudonym = (id: string) => pseudonym('claude-session', id);
export const codexThreadPseudonym = (id: string) => pseudonym('codex-thread', id);
export const antigravityConversationPseudonym = (id: string) =>
  pseudonym('antigravity-conversation', id);

export type MarkClient = 'claude-code' | 'codex' | 'antigravity';

/** Digests only: a commit can stand in two projects of one user, such as a repository and its fork. */
export interface MarkedProject {
  readonly schemaVersion: 1;
  readonly name: string | null;
  readonly folder: string | null;
}

/** One moment at which a client session worked on a commit. It holds no path and no text. */
export interface SessionMark {
  readonly schemaVersion: 1 | 2 | 3;
  readonly kind: 'session-mark';
  readonly client: MarkClient;
  /** The session as the client's own records name it, hashed the same way. */
  readonly session: string;
  /** The digest of the worktree, as a hook marker names it. */
  readonly worktree: string | null;
  readonly head: string;
  readonly at: string;
  /** Version 2: the project as `project.json` names it beside a kept result, `null` for unknown. */
  readonly project?: MarkedProject | null;
  /** Version 2, both: what the session says about itself. `null` says nothing. */
  readonly role?: string | null;
  readonly pullRequest?: number | null;
  /**
   * Version 3: whether the commit was made in this very folder, by its history. A session can also begin
   * on a commit of somebody else. `null`: the history does not say so.
   */
  readonly made?: boolean | null;
}

/** The configured role that `temrax route` ran a work job for. The result does not hold it. */
export interface JobMark {
  readonly schemaVersion: 1;
  readonly kind: 'job-mark';
  /** The job as its events name it in `context.run`. */
  readonly job: string;
  readonly role: string;
}

export const MARK_BYTES = 4 * 1024;

/** A work job as its events name it in `context.run`. */
export const workJobPseudonym = (job: string) => pseudonym('work-job', job);

// The name a client gives each command it starts, equal to the name of its own session file.
const clients = {
  'claude-code': { variable: 'CLAUDE_CODE_SESSION_ID', pseudonym: claudeSessionPseudonym },
  codex: { variable: 'CODEX_THREAD_ID', pseudonym: codexThreadPseudonym },
  antigravity: {
    variable: 'ANTIGRAVITY_CONVERSATION_ID',
    pseudonym: antigravityConversationPseudonym,
  },
} as const satisfies Record<
  MarkClient,
  { readonly variable: string; readonly pseudonym: (id: string) => string }
>;
const sessionId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const digest = /^[0-9a-f]{64}$/u;
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** Any role name of a project. The configuration does not have to know it. */
export const markedRole = /^[a-z][a-z0-9_-]{0,63}$/u;

/**
 * `temrax route` tells its worker so, whose session the result of the job counts already. No client
 * gets a variable whose name starts with `TEMRAX_`, since keys are named so.
 */
export const ROUTED_WORKER = 'ROUTED_BY_TEMRAX';

/**
 * The session that started this command, or `null`. A client started by another one inherits its
 * name, so two names leave the caller open. A routed worker is no caller.
 */
export function callingSession(
  environment: Readonly<Record<string, string | undefined>>,
): Pick<SessionMark, 'client' | 'session'> | null {
  if (environment[ROUTED_WORKER]) return null;
  const named = (Object.keys(clients) as MarkClient[]).flatMap((client) => {
    const id = environment[clients[client].variable];
    return id ? [{ client, id }] : [];
  });
  const [caller, ...others] = named;
  if (!caller || others.length > 0 || !sessionId.test(caller.id)) return null;
  return { client: caller.client, session: clients[caller.client].pseudonym(caller.id) };
}

/**
 * Whether a client started this command, also when it stays open which one or which session. A worker
 * of `temrax route` is one, too, whatever its client says of itself.
 */
export const startedByClient = (
  environment: Readonly<Record<string, string | undefined>>,
): boolean =>
  Boolean(environment[ROUTED_WORKER]) ||
  Boolean(environment.CLAUDECODE) ||
  Object.values(clients).some(({ variable }) => environment[variable]);

/** Keeps a mark as one whole file in an existing folder of its own. A link is no such folder. */
export function keepMark(folder: string, mark: SessionMark | JobMark): void {
  if (!lstatSync(folder).isDirectory()) return;
  const text = JSON.stringify(mark);
  const draft = join(folder, `.${randomUUID()}.tmp`);
  writeFileSync(draft, text, { flag: 'wx', mode: 0o600 });
  renameSync(draft, join(folder, `${sha256(text)}.json`));
}

/** The session that a client's own file holds, by its name. Antigravity names a folder after it. */
export function fileSession(client: MarkClient, name: string): string | null {
  if (client === 'antigravity')
    return sessionId.test(name) ? clients[client].pseudonym(name) : null;
  const id = name.endsWith('.jsonl') ? name.slice(0, -6).slice(-36) : '';
  if (!sessionId.test(id) || (client === 'claude-code' && name.length !== 42)) return null;
  return clients[client].pseudonym(id);
}

const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && digest.test(value);
const isDigestOrNull = (value: unknown) => value === null || isDigest(value);
const isProject = (value: unknown) =>
  value === null ||
  (isPlainObject(value) &&
    Object.keys(value).length === 3 &&
    value.schemaVersion === 1 &&
    isDigestOrNull(value.name) &&
    isDigestOrNull(value.folder));
const isRole = (value: unknown): value is string =>
  typeof value === 'string' && markedRole.test(value);
const keysOf = {
  'job-mark 1': ['job', 'role'],
  'session-mark 1': ['client', 'session', 'worktree', 'head', 'at'],
  'session-mark 2': [
    ...['client', 'session', 'worktree', 'head', 'at'],
    ...['project', 'role', 'pullRequest'],
  ],
  'session-mark 3': [
    ...['client', 'session', 'worktree', 'head', 'at'],
    ...['project', 'role', 'pullRequest', 'made'],
  ],
} as const;

/** Reads a mark in one of its closed forms. `null` is a mark of a version that is not known here. */
export function parseMark(record: TelemetryRecord): SessionMark | JobMark | null {
  const { document } = readJsonObject(record, MARK_BYTES);
  const form = `${String(document.kind)} ${String(document.schemaVersion)}`;
  const keys = Object.hasOwn(keysOf, form) ? keysOf[form as keyof typeof keysOf] : null;
  const isMark = document.kind === 'session-mark' || document.kind === 'job-mark';
  if (keys === null && isMark && Number.isSafeInteger(document.schemaVersion)) return null;
  if (
    keys === null ||
    Object.keys(document).length !== keys.length + 2 ||
    !keys.every((key) => Object.hasOwn(document, key))
  )
    throw new TelemetryRecordRefusal();
  const { job, client, session, worktree, head, at, project, role, pullRequest, made } = document;
  if (form === 'job-mark 1') {
    if (!isDigest(job) || !isRole(role)) throw new TelemetryRecordRefusal();
    return { schemaVersion: 1, kind: 'job-mark', job, role };
  }
  if (
    typeof client !== 'string' ||
    !Object.hasOwn(clients, client) ||
    !isDigest(session) ||
    !isDigestOrNull(worktree) ||
    !isProject(project ?? null) ||
    typeof head !== 'string' ||
    !commit.test(head) ||
    !isUtcTimestamp(at) ||
    !(role == null || isRole(role)) ||
    !(made == null || typeof made === 'boolean') ||
    !(pullRequest == null || (Number.isSafeInteger(pullRequest) && (pullRequest as number) > 0))
  )
    throw new TelemetryRecordRefusal();
  return document as unknown as SessionMark;
}
