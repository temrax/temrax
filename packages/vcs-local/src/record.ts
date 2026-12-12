import { AdapterRefusal, type PullRequest, type RevisionPair } from '@temrax/core/vcs';
import { checked, git, refValue } from './git.ts';

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && value.length === 40 && /^[a-f0-9]+$/.test(value);
}

export function pullRef(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new AdapterRefusal('invalid_input');
  return `refs/temrax/pulls/${id}`;
}

function decodeRecord(text: string, id: number): PullRequest {
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw new AdapterRefusal('invalid_record');
    throw error;
  }
  if (
    !fields ||
    typeof fields !== 'object' ||
    Object.keys(fields).length !== 5 ||
    !('version' in fields) ||
    fields.version !== 1 ||
    !('id' in fields) ||
    fields.id !== id ||
    !('base' in fields) ||
    !isObjectId(fields.base) ||
    !('head' in fields) ||
    !isObjectId(fields.head) ||
    !('state' in fields)
  )
    throw new AdapterRefusal('invalid_record');
  const { base, head, state } = fields;
  if (state !== 'draft' && state !== 'ready' && state !== 'queued' && state !== 'merged') {
    throw new AdapterRefusal('unknown_state');
  }
  return { version: 1, id, base, head, state };
}

export async function readRecord(
  directory: string,
  tree: string,
  id: number,
): Promise<PullRequest> {
  if (checked(await git(directory, ['cat-file', '-t', tree])).trim() !== 'tree') {
    throw new AdapterRefusal('invalid_record');
  }
  const entry = checked(await git(directory, ['ls-tree', '-z', tree]));
  const match = /^100644 blob ([a-f0-9]{40})\tpr\.json\0$/.exec(entry);
  if (!match?.[1]) throw new AdapterRefusal('invalid_record');
  return decodeRecord(checked(await git(directory, ['cat-file', 'blob', match[1]])), id);
}

export async function snapshot(directory: string, id: number) {
  const ref = pullRef(id);
  const stored = await refValue(directory, ref);
  if (!stored) throw new AdapterRefusal('missing_pr');
  return { ref, stored, record: await readRecord(directory, stored, id) };
}

export async function boundSnapshot(directory: string, { id, base, head }: RevisionPair) {
  const request = await snapshot(directory, id);
  if (request.record.base !== base) throw new AdapterRefusal('base_mismatch');
  if (request.record.head !== head) throw new AdapterRefusal('head_mismatch');
  return request;
}

/** The reports of a request: a tree with one blob `<record digest>.md` per reported record. */
export function reportRef(id: number): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new AdapterRefusal('invalid_input');
  return `refs/temrax/reports/${id}`;
}

export type StoredReport = Readonly<{ blob: string; record: string }>;

const REPORT_ENTRY = /^100644 blob ([a-f0-9]{40})\t([a-f0-9]{64})\.md$/u;

/** Every entry of a reports tree; anything else in it, or another object, is `invalid_record`. */
export async function readReports(directory: string, tree: string): Promise<StoredReport[]> {
  if (checked(await git(directory, ['cat-file', '-t', tree])).trim() !== 'tree') {
    throw new AdapterRefusal('invalid_record');
  }
  const listing = checked(await git(directory, ['ls-tree', '-z', tree]));
  if (listing === '') return [];
  if (!listing.endsWith('\0')) throw new AdapterRefusal('invalid_record');
  const reports = listing
    .slice(0, -1)
    .split('\0')
    .map((entry) => {
      const match = REPORT_ENTRY.exec(entry);
      if (!match) throw new AdapterRefusal('invalid_record');
      return { blob: match[1]!, record: match[2]! };
    });
  // One blob per reported record: a record named twice is no reports tree.
  if (new Set(reports.map((entry) => entry.record)).size !== reports.length)
    throw new AdapterRefusal('invalid_record');
  return reports;
}

export async function writeTree(directory: string, record: PullRequest): Promise<string> {
  const file = checked(
    await git(directory, ['hash-object', '-w', '--stdin'], JSON.stringify(record) + '\n'),
  ).trim();
  return checked(await git(directory, ['mktree'], `100644 blob ${file}\tpr.json\n`)).trim();
}
