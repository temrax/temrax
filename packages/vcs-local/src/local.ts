import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { whileChanging } from '@temrax/core';
import {
  AdapterRefusal,
  isReviewReport,
  isVcsAccount,
  REPORT_BYTES,
  type MergeRequest,
  type MergeResult,
  type PullRequest,
  type PullTarget,
  type ReportReceipt,
  type ReportStore,
  type ReviewReport,
  type RevisionPair,
  type Vcs,
  type WithMergeLock,
} from '@temrax/core/vcs';
import { checked, git, refValue } from './git.ts';
import {
  boundSnapshot,
  isObjectId,
  pullRef,
  readReports,
  reportRef,
  snapshot,
  writeTree,
} from './record.ts';
import { headTree, main, mergeLock, requireTarget, serializeMerges } from './target.ts';

const queueKey = 'temrax.mergeQueue';
export { REPORT_BYTES };
export { accountGitPlaces, usualGitPlaces } from './git-program.ts';
// How often a report is added again after another writer moved the reports ref first.
const REPORT_ATTEMPTS = 3;

/**
 * The one transaction that publishes a report: the request ref must still name the state whose head
 * was checked, and the reports ref moves by compare-and-set from `stored` (absent: created).
 */
export function reportChange(
  pullRef: string,
  pullStored: string,
  reportsRef: string,
  stored: string | undefined,
  tree: string,
): string {
  const move =
    stored === undefined
      ? `create ${reportsRef} ${tree}`
      : `update ${reportsRef} ${tree} ${stored}`;
  return `verify ${pullRef} ${pullStored}\n${move}\n`;
}

/** The request state a report publication is bound to: its ref and the value read; none outside. */
type RequestGuard = () => Promise<Readonly<{ ref: string; stored: string }> | null>;

// One blob `<record>.md` per reported record in the request's reports tree, added by
// compare-and-set; a record reported before keeps its first text. With a request, the same
// transaction verifies that the request still is in the state the guard read.
async function publishReport(
  directory: string,
  id: number,
  report: ReviewReport,
  guard: RequestGuard,
): Promise<ReportReceipt> {
  const ref = reportRef(id);
  if (!isReviewReport(report)) throw new AdapterRefusal('invalid_input');
  const { record, body } = report;
  for (let attempt = 0; attempt < REPORT_ATTEMPTS; attempt += 1) {
    // The request as it is now: the transaction below publishes only while it stays so.
    const request = await guard();
    const stored = await refValue(directory, ref);
    const reports = stored === undefined ? [] : await readReports(directory, stored);
    if (reports.some((entry) => entry.record === record)) return { repeated: true };
    const blob = checked(await git(directory, ['hash-object', '-w', '--stdin'], body)).trim();
    const listing = [...reports, { blob, record }]
      .map((entry) => `100644 blob ${entry.blob}\t${entry.record}.md\n`)
      .join('');
    const tree = checked(await git(directory, ['mktree'], listing)).trim();
    const change =
      request === null
        ? `${stored === undefined ? `create ${ref} ${tree}` : `update ${ref} ${tree} ${stored}`}\n`
        : reportChange(request.ref, request.stored, ref, stored, tree);
    const result = await git(directory, ['update-ref', '--stdin'], change);
    if (result.code === 0) return { repeated: false };
    // Only another writer's move of either ref is retried (a moved request is checked again);
    // a failure with both refs unmoved is Git's own.
    if (
      (await refValue(directory, ref)) === stored &&
      (request === null || (await refValue(directory, request.ref)) === request.stored)
    )
      checked(result);
  }
  throw new AdapterRefusal('concurrent_edit');
}

/**
 * The report store of a repository whose requests another adapter holds (a platform adapter in
 * single-user mode, where records and reports stay local): the same reports tree per request,
 * `refs/temrax/reports/<id>` in the Git directory `path`, with no local request to bind. The
 * adapter that holds the request checks its head before it stores.
 */
export function localReportStore(path: string): ReportStore {
  const directory = resolve(path);
  return { add: (id, report) => publishReport(directory, id, report, async () => null) };
}

/** `queue`: `merge` enqueues and `land` publishes, as a platform merge queue does. */
export type LocalOptions = Readonly<{ queue?: boolean }>;

/** The local adapter. `land` is the platform's side of the queue, not part of the core contract. */
export interface LocalVcs extends Vcs {
  readonly withMergeLock: WithMergeLock;
  land(id: number): Promise<MergeResult>;
}

async function requireCommit(directory: string, oid: string): Promise<void> {
  if (!isObjectId(oid)) throw new AdapterRefusal('invalid_input');
  const kind = checked(
    await git(directory, ['cat-file', '--batch-check=%(objecttype)'], oid + '\n'),
  ).trim();
  if (kind !== 'commit') throw new AdapterRefusal('invalid_input');
}

/** A bench identity belongs to this repository alone, including for linked checkouts. */
export async function localAccount(directory: string): Promise<string> {
  const { code, output } = await git(directory, [
    'config',
    '--local',
    '--no-includes',
    '--get-all',
    'temrax.account',
  ]);
  const account = output.replace(/\r?\n$/u, '');
  if (code !== 0 || !isVcsAccount(account)) throw new AdapterRefusal('invalid_record');
  return account;
}

class LocalAdapter implements LocalVcs {
  private readonly directory: string;
  private readonly queue: boolean;
  readonly withMergeLock: WithMergeLock;

  constructor(directory: string, queue: boolean) {
    this.directory = directory;
    this.queue = queue;
    this.withMergeLock = queue
      ? async () => {
          throw new AdapterRefusal('queue_required');
        }
      : serializeMerges(directory);
  }

  currentAccount(): Promise<string> {
    return localAccount(this.directory);
  }

  async openDraft({ id, base, head }: RevisionPair): Promise<PullRequest> {
    const ref = pullRef(id);
    await requireCommit(this.directory, base);
    await requireCommit(this.directory, head);
    const record = { version: 1, id, base, head, state: 'draft' } as const;
    const tree = await writeTree(this.directory, record);
    // JSON strings are not object edges. Keep the commits reachable when fixture branches disappear.
    const pins = `refs/temrax/revisions/${id}`;
    const result = await git(
      this.directory,
      ['update-ref', '--stdin'],
      `create ${ref} ${tree}\ncreate ${pins}/base ${base}\ncreate ${pins}/head ${head}\n`,
    );
    if (result.code !== 0 && (await refValue(this.directory, ref)))
      throw new AdapterRefusal('duplicate_id');
    checked(result);
    return record;
  }

  async read(id: number): Promise<PullRequest> {
    return (await snapshot(this.directory, id)).record;
  }

  async readTarget(id: number): Promise<PullTarget> {
    return {
      pull: await this.read(id),
      capabilities: {
        queue: this.queue ? 'local-queue' : 'serialized-merge',
        requiredCheck: 'local-gate',
        checkStatusWithSha: 'local-ci',
        draftStatus: 'available',
        codeOwnerApproval: 'blocked',
        soleWriter: 'single-user-repository',
        conditionalUpdate: 'available',
      },
    };
  }

  async ready(id: number): Promise<PullRequest> {
    const { ref, stored, record } = await snapshot(this.directory, id);
    if (record.state === 'ready') return record;
    if (record.state !== 'draft') throw new AdapterRefusal('wrong_state');
    return this.transition(ref, stored, { ...record, state: 'ready' });
  }

  async merge({ id, base, head, tree }: MergeRequest): Promise<MergeResult> {
    if (!isObjectId(base) || !isObjectId(head) || !isObjectId(tree))
      throw new AdapterRefusal('invalid_input');
    const { ref, stored, record } = await boundSnapshot(this.directory, { id, base, head });
    // The merge is a fast-forward, so it publishes the head's own tree.
    if ((await headTree(this.directory, head)) !== tree) throw new AdapterRefusal('tree_mismatch');
    if (record.state === 'merged') return { outcome: 'merged', pull: record };
    if (record.state === 'queued') return { outcome: 'enqueued', pull: record };
    if (record.state !== 'ready') throw new AdapterRefusal('wrong_state');
    await requireTarget(this.directory, record);
    const state = this.queue ? 'queued' : 'merged';
    const pull = await this.transition(ref, stored, { ...record, state });
    return { outcome: this.queue ? 'enqueued' : 'merged', pull };
  }

  async land(id: number): Promise<MergeResult> {
    const { ref, stored, record } = await snapshot(this.directory, id);
    if (record.state !== 'queued') throw new AdapterRefusal('wrong_state');
    try {
      await requireTarget(this.directory, record);
      return {
        outcome: 'merged',
        pull: await this.transition(ref, stored, { ...record, state: 'merged' }),
      };
    } catch (error) {
      // A queue drops a request it cannot land; the caller must decide again.
      if (
        error instanceof AdapterRefusal &&
        (error.reason === 'stale_base' || error.reason === 'non_fast_forward')
      ) {
        await this.transition(ref, stored, { ...record, state: 'ready' });
      }
      throw error;
    }
  }

  // The report is bound to the request's head now, in the transaction that publishes it.
  async report(id: number, report: ReviewReport): Promise<ReportReceipt> {
    return publishReport(this.directory, id, report, async () => {
      const pull = await snapshot(this.directory, id);
      if (pull.record.head !== report.head) throw new AdapterRefusal('head_mismatch');
      return { ref: pull.ref, stored: pull.stored };
    });
  }

  private async transition(
    ref: string,
    oldStored: string,
    next: PullRequest,
  ): Promise<PullRequest> {
    const newStored = await writeTree(this.directory, next);
    const changes = [`update ${ref} ${newStored} ${oldStored}`];
    if (next.state === 'merged') {
      // A single-user merge cannot move the target out from under a serialized judgement.
      if (!this.queue) changes.push(`verify ${mergeLock}`);
      changes.push(`update ${main} ${next.head} ${next.base}`);
    }
    if (next.state === 'queued') changes.push(`verify ${main} ${next.base}`);
    const result = await git(this.directory, ['update-ref', '--stdin'], changes.join('\n') + '\n');
    if (result.code !== 0) {
      const current = await refValue(this.directory, ref);
      if (current === newStored) return next;
      if (current !== oldStored) throw new AdapterRefusal('concurrent_edit');
      if (next.state === 'merged' && !this.queue && (await refValue(this.directory, mergeLock)))
        throw new AdapterRefusal('lock_held');
      if (
        (next.state === 'merged' || next.state === 'queued') &&
        (await refValue(this.directory, main)) !== next.base
      ) {
        throw new AdapterRefusal('stale_base');
      }
      checked(result);
    }
    return next;
  }
}

export async function createLocalVcs(path: string, options: LocalOptions = {}): Promise<LocalVcs> {
  const directory = resolve(path);
  try {
    await mkdir(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new AdapterRefusal('invalid_repository');
    }
    throw error;
  }
  checked(
    await git(directory, [
      'init',
      '--bare',
      '--object-format=sha1',
      '--initial-branch=main',
      '--template=',
      directory,
    ]),
  );
  const queue = options.queue === true;
  if (queue) checked(await whileChanging(() => git(directory, ['config', queueKey, 'true'])));
  return new LocalAdapter(directory, queue);
}

export async function openLocalVcs(path: string): Promise<LocalVcs> {
  if (!path) throw new AdapterRefusal('invalid_repository');
  const directory = resolve(path);
  const details = await git(directory, [
    'rev-parse',
    '--is-bare-repository',
    '--show-object-format',
  ]);
  if (details.code !== 0 || details.output.trim() !== 'true\nsha1')
    throw new AdapterRefusal('invalid_repository');
  const setting = await git(directory, ['config', '--get', queueKey]);
  if (setting.code === 1) return new LocalAdapter(directory, false);
  if (setting.code !== 0 || setting.output !== 'true\n')
    throw new AdapterRefusal('invalid_repository');
  return new LocalAdapter(directory, true);
}

/** Read the exact body stored for this record. Reports are local, never gate inputs. */
export async function localReport(
  path: string,
  id: number,
  digest: string,
): Promise<string | null> {
  const directory = resolve(path);
  const tip = await refValue(directory, reportRef(id));
  if (!tip) return null;
  const entry = (await readReports(directory, tip)).find((item) => item.record === digest);
  return entry ? checked(await git(directory, ['cat-file', 'blob', entry.blob])) : null;
}
