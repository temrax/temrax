// The `git-ref` destination asks Git, the authority, to store the journal: each append writes one
// blob, one tree and one commit with Git's plumbing and moves the stream's journal ref with a
// compare-and-swap on its old value. It never touches a branch, `HEAD`, the index or the working
// tree, never runs a hook-bearing porcelain command and never talks to a remote.
import { createHash } from 'node:crypto';
import { whileChanging } from '@temrax/core';
import { observationNamespace } from '@temrax/core/observation';
import { readTeamEntry, teamAccount } from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { observerProgram } from './git-program.ts';
import {
  checkLines,
  DestinationBroken,
  DestinationConflict,
  type JournalDestination,
} from './destination.ts';
import type { StreamLayout } from './layout.ts';

/** The only Git subcommands this destination runs. */
export const gitSubcommands: ReadonlySet<string> = new Set([
  'for-each-ref',
  'rev-list',
  'cat-file',
  'hash-object',
  'mktree',
  'commit-tree',
  'update-ref',
]);

export class GitFailure extends Error {
  readonly code = 'git_failed';
  readonly subcommand: string;

  constructor(subcommand: string) {
    super(`git_failed: ${subcommand}`);
    this.name = 'GitFailure';
    this.subcommand = subcommand;
  }
}

interface GitResult {
  readonly code: number;
  readonly stdout: Buffer;
}

// A fixed, visibly invented identity: the journal commit names no person.
const identity = {
  GIT_AUTHOR_NAME: 'Temrax observer',
  GIT_AUTHOR_EMAIL: 'observer@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax observer',
  GIT_COMMITTER_EMAIL: 'observer@temrax.invalid',
};

// A regular file cannot contain a reference-transaction hook, even on Windows.
const noHooks = join(import.meta.filename, 'hooks');
// Nor a graft file: `info/grafts` of the repository gives no commit other parents.
const noGrafts = join(import.meta.filename, 'no-grafts');

function environment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...env,
    // No user or system configuration (no signing, no hooks path, no URL rewrites), no replace
    // objects, no lazy fetch of a partial clone and no transport protocol at all.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGrafts,
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    ...extra,
  };
}

/** Runs one allowed Git subcommand in the repository; its argv is built here only. */
export function runGit(
  repository: string,
  args: readonly string[],
  input?: string,
  extra?: Record<string, string>,
): Promise<GitResult> {
  const subcommand = args[0];
  if (subcommand === undefined || !gitSubcommands.has(subcommand))
    return Promise.reject(new TypeError('Git subcommand not allowed'));
  return new Promise((resolve, reject) => {
    const git = observerProgram(repository, 'git');
    if (!git) throw new GitFailure(subcommand);
    const child = execFile(
      git,
      ['-c', 'protocol.allow=never', '-c', `core.hooksPath=${noHooks}`, ...args],
      {
        cwd: repository,
        env: environment(extra),
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 256 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(error);
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      // Git ended before it read its input, which macOS also calls ENOTCONN. Its exit code decides.
      if (error.code !== 'EPIPE' && error.code !== 'ENOTCONN') reject(error);
    });
    child.stdin?.end(input ?? '');
  });
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const entriesFile = 'entries.jsonl';
const decoder = new TextDecoder('utf-8', { fatal: true });

async function checked(
  repository: string,
  args: readonly string[],
  input?: string,
  extra?: Record<string, string>,
): Promise<string> {
  const result = await runGit(repository, args, input, extra);
  if (result.code !== 0) throw new GitFailure(args[0]!);
  return result.stdout.toString('utf8');
}

async function readTip(repository: string, ref: string): Promise<string | null> {
  const listing = await checked(repository, [
    'for-each-ref',
    '--format=%(refname) %(objectname) %(objecttype) %(symref)',
    ref,
  ]);
  for (const line of listing.split('\n')) {
    const [name, object, type, target] = line.split(' ');
    if (name !== ref) continue;
    if (target) throw new DestinationBroken('ref_symbolic');
    if (type !== 'commit' || !oid.test(object ?? '')) throw new DestinationBroken('ref_not_commit');
    return object!;
  }
  return null;
}

async function linearHistory(repository: string, tip: string): Promise<string[]> {
  const listing = await checked(repository, ['rev-list', '--reverse', '--parents', tip]);
  const commits: string[] = [];
  for (const line of listing.split('\n').filter((row) => row !== '')) {
    const [commit, ...parents] = line.split(' ');
    const previous = commits.at(-1);
    if (
      !oid.test(commit ?? '') ||
      (previous === undefined
        ? parents.length !== 0
        : parents.length !== 1 || parents[0] !== previous)
    )
      throw new DestinationBroken('history_not_linear');
    commits.push(commit!);
  }
  if (commits.at(-1) !== tip) throw new DestinationBroken('history_not_linear');
  return commits;
}

// Parses `cat-file --batch` output: per request a header, the content and a line feed.
function* batchContents(output: Buffer, type = 'blob'): Generator<Buffer | null> {
  let at = 0;
  while (at < output.length) {
    const headerEnd = output.indexOf(0x0a, at);
    if (headerEnd < 0) throw new DestinationBroken('batch_output');
    const header = output.subarray(at, headerEnd).toString('utf8').split(' ');
    at = headerEnd + 1;
    if (header.length !== 3) {
      yield null; // missing or ambiguous object
      continue;
    }
    const size = Number(header[2]);
    if (!Number.isSafeInteger(size) || at + size + 1 > output.length)
      throw new DestinationBroken('batch_output');
    yield header[1] === type ? output.subarray(at, at + size) : null;
    at += size + 1;
  }
}

export function gitRefDestination(layout: StreamLayout): JournalDestination {
  const prefix = streamPrefix(layout);
  const account = layout.privateAccount;
  if (account !== undefined && !teamAccount(account)) throw new DestinationBroken('account');
  const ref =
    prefix +
    (account === undefined ? '' : 'private/person-' + account.toLowerCase() + '/') +
    'journal';
  if (layout.ref !== ref) throw new DestinationBroken('ref');
  return openGitJournal(layout, ref);
}

function streamPrefix(layout: StreamLayout) {
  return observationNamespace({ namespace: layout.namespace.name }).streams[layout.stream]
    .refPrefix;
}

export function teamRef(layout: StreamLayout, account: string): string {
  if (!teamAccount(account)) throw new DestinationBroken('account');
  return streamPrefix(layout) + 'team/person-' + account.toLowerCase();
}

export async function teamRefs(layout: StreamLayout): Promise<string[]> {
  const prefix = streamPrefix(layout) + 'team/';
  const result = await checked(layout.repository ?? layout.root, [
    'for-each-ref',
    '--format=%(refname)',
    prefix,
  ]);
  return result.split('\n').filter(Boolean);
}

export function teamDestination(layout: StreamLayout, account: string): JournalDestination {
  return openGitJournal(layout, teamRef(layout, account), account);
}

// Check the actual parent and sole tree entry too. Extending a commit that merely
// contains a valid journal blob could attach private history to the team ref.
function checkCommit(
  commit: Buffer | null | undefined,
  id: string,
  parent: string | undefined,
  blob: Buffer,
) {
  const hash = (kind: string, bytes: Buffer) =>
    createHash(id.length === 40 ? 'sha1' : 'sha256')
      .update(kind + ' ' + bytes.length + '\0')
      .update(bytes)
      .digest();
  const tree = hash(
    'tree',
    Buffer.concat([Buffer.from('100644 entries.jsonl\0'), hash('blob', blob)]),
  );
  const who = identity.GIT_AUTHOR_NAME + ' <' + identity.GIT_AUTHOR_EMAIL + '> ';
  const text = commit?.toString('utf8');
  const date = text?.match(/\nauthor [^\n]+ (\d+ \+0000)\n/u)?.[1];
  if (
    !date ||
    text !==
      'tree ' +
        tree.toString('hex') +
        '\n' +
        (parent ? 'parent ' + parent + '\n' : '') +
        'author ' +
        who +
        date +
        '\ncommitter ' +
        who +
        date +
        '\n\nTemrax observation journal\n'
  )
    throw new DestinationBroken('team_history');
}

function openGitJournal(layout: StreamLayout, ref: string, team?: string): JournalDestination {
  const repository = layout.repository ?? layout.root;
  let next = 0;
  let previous: string | null = null;
  function accept(line: string) {
    if (/[\r\n]/u.test(line)) throw new DestinationBroken('team_line');
    const entry = readTeamEntry(line);
    if (
      entry.event.context.account.toLowerCase() !== team?.toLowerCase() ||
      entry.event.stream !== layout.stream ||
      entry.sequence !== next ||
      entry.previous !== previous
    )
      throw new DestinationBroken('team_chain');
    next++;
    previous = sha256(line);
  }
  // The tip the last complete read or append left: `null` for no ref, `undefined` before a read.
  let expected: string | null | undefined;
  const destination: JournalDestination = {
    kind: 'git-ref',
    namespace: layout.namespace,
    stream: layout.stream,
    async *lines() {
      expected = undefined;
      next = 0;
      previous = null;
      const tip = await readTip(repository, ref);
      if (tip !== null) {
        const commits = await linearHistory(repository, tip);
        const output = await runGit(
          repository,
          ['cat-file', '--batch'],
          commits.map((commit) => `${commit}:${entriesFile}\n`).join(''),
        );
        if (output.code !== 0) throw new GitFailure('cat-file');
        const metadata = team
          ? batchContents(
              (await runGit(repository, ['cat-file', '--batch'], commits.join('\n') + '\n')).stdout,
              'commit',
            )
          : undefined;
        let count = 0;
        for (const content of batchContents(output.stdout)) {
          if (metadata) {
            if (!content || !content.length) throw new DestinationBroken('team_blob');
            checkCommit(metadata.next().value, commits[count]!, commits[count - 1], content);
          }
          count++;
          let text: string | null = null;
          try {
            text = content === null ? null : decoder.decode(content);
          } catch {
            text = null;
          }
          // A commit without a readable entries blob stands for one excluded line.
          if (
            text === null ||
            !text.endsWith('\n') ||
            (team && Buffer.byteLength(text) !== content?.length)
          ) {
            if (team) throw new DestinationBroken('team_blob');
            yield '';
          } else
            for (const line of text.slice(0, -1).split('\n')) {
              if (team) accept(line);
              yield line;
            }
        }
        if (count !== commits.length) throw new DestinationBroken('batch_output');
      }
      expected = tip;
    },
    async resume() {
      // Git writes objects whole and moves the ref in one transaction: nothing can be torn.
      // Objects of an append whose ref move never happened stay unreachable.
      expected = undefined;
      return { torn: false };
    },
    async appendAll(lines) {
      const batch = [...lines];
      if (!team) checkLines(batch, layout.stream, layout.privateAccount);
      if (batch.length === 0) return;
      if (expected === undefined) throw new DestinationConflict();
      const parent = expected;
      expected = undefined;
      if (team) for (const line of batch) accept(line);
      const blob = (
        await checked(repository, ['hash-object', '-w', '--stdin'], `${batch.join('\n')}\n`)
      ).trim();
      const tree = (
        await checked(repository, ['mktree'], `100644 blob ${blob}\t${entriesFile}\n`)
      ).trim();
      const at = `${Math.floor(Date.now() / 1000)} +0000`;
      const commit = (
        await checked(
          repository,
          [
            'commit-tree',
            '--no-gpg-sign',
            tree,
            ...(parent === null ? [] : ['-p', parent]),
            '-m',
            'Temrax observation journal',
          ],
          undefined,
          { ...identity, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
        )
      ).trim();
      if (![blob, tree, commit].every((value) => oid.test(value))) throw new GitFailure('object');
      const change =
        parent === null ? `create ${ref} ${commit}\n` : `update ${ref} ${commit} ${parent}\n`;
      const update = await whileChanging(() =>
        runGit(repository, ['update-ref', '--no-deref', '--stdin'], change),
      );
      if (update.code !== 0) throw new DestinationConflict();
      expected = commit;
    },
    async append(line) {
      await destination.appendAll([line]);
    },
  };
  return destination;
}
