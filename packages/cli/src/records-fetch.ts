// The reader of the published records in a run (`docs/design/published-records.md`): it lists the
// remote tips of exactly the published refs, fetches exactly those that exist into a repository
// that holds none of them yet, and checks that each fetched ref names the listed tip. The caller
// then checks the projection (`checkPublishedRecords`) and, right before it reports, lists the
// remote tips again (`listRemoteTips`). Git runs from its full path, without user or system
// configuration, hooks, credentials or terminal prompts, with one transport only: `https` for a
// URL, `file` for an absolute path (the tests' remote). No credential can reach the request: the
// repository's own configuration may hold only keys that start no program and move no path (no
// `http.*` header, cookie or credential setting), and Git runs with a home folder of its own that
// is empty, so no `.netrc` of the user's is read.
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { whileChanging } from '@temrax/core';
import { disposableFolder } from '@temrax/supervisor/host';
import { fileURLToPath } from 'node:url';
import type { PublishedTip } from '@temrax/gate';
import {
  refTips,
  resolveCommit,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type GitRepository,
} from '@temrax/verify';

export type FetchRefusalCode =
  | 'remote_unusable'
  | 'repository_configured'
  | 'listing_unreadable'
  | 'refs_present'
  | 'fetch_failed'
  | 'remote_moved';

export class FetchRefusal extends Error {
  readonly code: FetchRefusalCode;
  constructor(code: FetchRefusalCode) {
    super(code);
    this.name = 'FetchRefusal';
    this.code = code;
  }
}

// A hooks folder that never exists: its parent is this module's own file.
const noHooksPath = join(fileURLToPath(import.meta.url), 'no-hooks');
// An https URL without credentials, port or query: host, then a path of plain segments.
const HTTPS = /^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?:\/[A-Za-z0-9._-]+)+$/u;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REF = /^refs\/[A-Za-z0-9._/-]+$/u;

/** The one transport the remote may use; anything else refuses `remote_unusable`. */
export function transportOf(remote: string): 'https' | 'file' {
  if (HTTPS.test(remote) && !remote.includes('..')) return 'https';
  if (!remote.startsWith('-') && !remote.includes('://') && isAbsolute(remote)) return 'file';
  throw new FetchRefusal('remote_unusable');
}

// Variables that name a home, a configuration, a proxy (whose URL can carry a user and password)
// or credentials to Git or the transfer library. A fetch goes to the remote directly.
const DROPPED =
  /^(?:GIT_.*|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|XDG_CONFIG_HOME|CURL_HOME|NETRC|[A-Z]*_PROXY|NO_PROXY)$/iu;

/** Git's environment: no inherited Git variable, and `home` as the only home folder. */
export function transportEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !DROPPED.test(key))),
    HOME: home,
    USERPROFILE: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

/** The repository's own configuration holds only inert keys; any other refuses. */
async function checkOwnConfiguration(git: GitRepository): Promise<void> {
  let keys: readonly string[];
  try {
    keys = await untrustedConfigurationKeys(git);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new FetchRefusal('repository_configured');
    throw error;
  }
  if (keys.length > 0) throw new FetchRefusal('repository_configured');
}

/** Runs Git with the one transport allowed; answers its exit code and standard output. */
async function runTransport(
  git: GitRepository,
  transport: 'https' | 'file',
  args: readonly string[],
): Promise<{ readonly code: number; readonly stdout: string }> {
  if (!isAbsolute(git.git) || !isAbsolute(git.repository))
    throw new FetchRefusal('remote_unusable');
  await checkOwnConfiguration(git);
  const home = disposableFolder('temrax-records-home');
  try {
    return await whileChanging(() => transportRun(git, transport, args, home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function transportRun(
  git: GitRepository,
  transport: 'https' | 'file',
  args: readonly string[],
  home: string,
): Promise<{ readonly code: number; readonly stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      git.git,
      [
        '-c',
        'protocol.allow=never',
        '-c',
        `protocol.${transport}.allow=always`,
        '-c',
        `core.hooksPath=${noHooksPath}`,
        '-c',
        'core.fsmonitor=false',
        '-c',
        'credential.helper=',
        '-c',
        'http.extraHeader=',
        '-c',
        'http.proxy=',
        '-c',
        'transfer.fsckObjects=true',
        '-c',
        'gc.auto=0',
        '-c',
        'maintenance.auto=false',
        ...args,
      ],
      {
        cwd: git.repository,
        env: transportEnvironment(home),
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        timeout: 5 * 60 * 1000,
      },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(new FetchRefusal('fetch_failed'));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
  });
}

/**
 * The remote tips of exactly `refs`, in their order: each listed ref with its object, or `null`
 * when the remote has no such ref. A ref the remote lists twice, a line of another form, or a
 * failed listing refuses; refs the remote holds outside `refs` are never named.
 */
export async function listRemoteTips(
  git: GitRepository,
  remote: string,
  refs: readonly string[],
): Promise<PublishedTip[]> {
  const transport = transportOf(remote);
  if (refs.length === 0 || !refs.every((ref) => REF.test(ref)))
    throw new FetchRefusal('remote_unusable');
  const answer = await runTransport(git, transport, ['ls-remote', '--', remote, ...refs]);
  if (answer.code !== 0) throw new FetchRefusal('listing_unreadable');
  const listed = new Map<string, string>();
  for (const line of answer.stdout.split('\n').filter((text) => text.length > 0)) {
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\t(\S+)$/u.exec(line);
    if (!match) throw new FetchRefusal('listing_unreadable');
    // `ls-remote` matches a pattern by its tail: only an exact name counts.
    if (!refs.includes(match[2]!)) continue;
    if (listed.has(match[2]!)) throw new FetchRefusal('listing_unreadable');
    listed.set(match[2]!, match[1]!);
  }
  return refs.map((ref) => ({ ref, commit: listed.get(ref) ?? null }));
}

/**
 * Fetches the commit `commit` and its history from `remote` into `git` by its object ID, without a
 * ref, tags or submodules, over the same transport as the records. Answers once `git` holds it as
 * a commit; anything else refuses `fetch_failed`.
 */
export async function fetchCommit(
  git: GitRepository,
  remote: string,
  commit: string,
): Promise<void> {
  const transport = transportOf(remote);
  if (!OBJECT_ID.test(commit)) throw new FetchRefusal('remote_unusable');
  const fetched = await runTransport(git, transport, [
    'fetch',
    '--quiet',
    '--no-tags',
    '--no-write-fetch-head',
    '--no-recurse-submodules',
    '--',
    remote,
    commit,
  ]);
  if (fetched.code !== 0) throw new FetchRefusal('fetch_failed');
  try {
    if ((await resolveCommit(git, commit)) !== commit) throw new FetchRefusal('fetch_failed');
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new FetchRefusal('fetch_failed');
    throw error;
  }
}

/**
 * Fetches the published refs from `remote` into `git`, which must hold none of them: exactly the
 * listed refs that exist, each into the ref of the same name, without tags. Answers the fetched
 * tips, which equal the listing; a ref that moved on the remote in between refuses
 * `remote_moved`, and the caller fetches again.
 */
export async function fetchPublishedRecords(
  git: GitRepository,
  remote: string,
  refs: readonly string[],
): Promise<PublishedTip[]> {
  const transport = transportOf(remote);
  let present: readonly string[];
  try {
    present = await refTips(git, refs);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new FetchRefusal('fetch_failed');
    throw error;
  }
  if (present.length > 0) throw new FetchRefusal('refs_present');
  const listed = await listRemoteTips(git, remote, refs);
  const existing = listed.filter((tip) => tip.commit !== null);
  if (existing.length > 0) {
    const fetched = await runTransport(git, transport, [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-write-fetch-head',
      '--no-recurse-submodules',
      '--',
      remote,
      ...existing.map((tip) => `${tip.ref}:${tip.ref}`),
    ]);
    if (fetched.code !== 0) throw new FetchRefusal('fetch_failed');
  }
  let after: readonly string[];
  try {
    after = await refTips(git, refs);
  } catch (error) {
    if (error instanceof VerifyRefusal) throw new FetchRefusal('fetch_failed');
    throw error;
  }
  const local = new Map(after.map((line) => [line.split('\0')[0]!, line.split('\0')[1]!]));
  for (const tip of listed) {
    const object = local.get(tip.ref) ?? null;
    if (object !== null && !OBJECT_ID.test(object)) throw new FetchRefusal('fetch_failed');
    if (object !== tip.commit) throw new FetchRefusal('remote_moved');
  }
  return listed;
}
