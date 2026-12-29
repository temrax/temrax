import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import {
  ConfigRefusal,
  operationSettings,
  resolveConfig,
  type EffectiveConfig,
} from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { queueGateStage } from '@temrax/gate';
import { isBranchName } from '@temrax/vcs-github';
import {
  baseConfiguration,
  fileBlob,
  gitEnvironment,
  githubRemote,
  gitSettings,
  isGithubHost,
  resolveCommit,
  VerifyRefusal,
  type GitRepository,
} from '@temrax/verify';
import { baseCure } from './cures.ts';
import { CliRefusal } from './outcome.ts';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ORIGIN_PREFIX = 'refs/remotes/origin/';
const HEADS_PREFIX = 'refs/heads/';
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
const ORIGIN_MAIN = 'refs/remotes/origin/main';
const LOCAL_MAIN = 'refs/heads/main';
const CONFIG_FILE = 'temrax.config.json';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface SiteRefs {
  readonly originHead: { readonly commit: string | null; readonly target: string } | null;
  readonly originMain: string | null;
  readonly localMain: string | null;
  readonly originBranches: readonly { readonly name: string; readonly commit: string }[];
}

type ConfigRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok'; readonly config: EffectiveConfig }
  | { readonly kind: 'error'; readonly error: unknown };

function gitPlumbing(
  repo: GitRepository,
  args: readonly string[],
  input?: Buffer,
): Promise<{ readonly code: number; readonly stdout: Buffer }> {
  if (!isAbsolute(repo.git) || !isAbsolute(repo.repository))
    return Promise.reject(new VerifyRefusal('unresolvable_source'));
  return new Promise((resolve, reject) => {
    const child = execFile(
      repo.git,
      [...gitSettings, ...args],
      {
        cwd: repo.repository,
        env: gitEnvironment(),
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout) => {
        if (error && (typeof error.code !== 'number' || error.signal)) {
          reject(new VerifyRefusal('git_failed'));
          return;
        }
        resolve({ code: typeof error?.code === 'number' ? error.code : 0, stdout });
      },
    );
    child.stdin?.on('error', () => undefined);
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

/**
 * Reads a Git object's real type and bytes in one `cat-file --batch` call.
 * Returns `null` when the object is missing or not a blob (matching `fileBlob(...) === null`).
 */
async function readBlobOrAbsent(repo: GitRepository, object: string): Promise<Buffer | null> {
  if (!OBJECT_ID.test(object)) throw new VerifyRefusal('git_failed');
  const answer = await gitPlumbing(
    repo,
    ['cat-file', '--batch'],
    Buffer.from(object + '\n', 'utf8'),
  );
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  const output = answer.stdout;
  const lineEnd = output.indexOf(0x0a);
  if (lineEnd < 0) throw new VerifyRefusal('git_failed');
  const header = decodeGitText(output.subarray(0, lineEnd));
  if (header === `${object} missing` && output.length === lineEnd + 1) return null;
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([a-z]+) (0|[1-9][0-9]{0,14})$/u.exec(header);
  if (!match || match[1] !== object) throw new VerifyRefusal('git_failed');
  const start = lineEnd + 1;
  const end = start + Number(match[3]);
  if (output.length !== end + 1 || output[end] !== 0x0a) throw new VerifyRefusal('git_failed');
  return match[2] === 'blob' ? output.subarray(start, end) : null;
}

function decodeGitText(bytes: Buffer): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new VerifyRefusal('git_failed');
  }
}

function commitOf(
  oid: string | undefined,
  type: string | undefined,
  derefOid: string | undefined,
  derefType: string | undefined,
): string | null {
  if (type === 'commit' && oid && OBJECT_ID.test(oid)) return oid;
  if (type === 'tag' && derefType === 'commit' && derefOid && OBJECT_ID.test(derefOid))
    return derefOid;
  return null;
}

/** Reads origin/HEAD, origin/* and refs/heads/* in one snapshot (plus symbolic-ref if origin/HEAD is absent/dangling). */
async function readSiteRefs(repo: GitRepository): Promise<SiteRefs> {
  const answer = await gitPlumbing(repo, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)',
    '--',
    ORIGIN_PREFIX,
    HEADS_PREFIX,
  ]);
  if (answer.code !== 0) throw new VerifyRefusal('git_failed');
  let originHead: SiteRefs['originHead'] = null;
  let originMain: string | null = null;
  let localMain: string | null = null;
  let originMainCaseVariant = false;
  let localMainCaseVariant = false;
  const originBranches: { readonly name: string; readonly commit: string }[] = [];
  for (const raw of decodeGitText(answer.stdout).split(/\r?\n/u)) {
    if (!raw) continue;
    const [refName, oid, type, derefOid, derefType, symref = ''] = raw.split('\0');
    const commit = commitOf(oid, type, derefOid, derefType);
    if (refName === ORIGIN_HEAD) {
      originHead = { commit, target: symref };
    } else if (refName === LOCAL_MAIN) {
      localMain = commit;
    } else if (refName?.startsWith(HEADS_PREFIX)) {
      if (refName.toLowerCase() === LOCAL_MAIN) localMainCaseVariant = true;
    } else if (refName?.startsWith(ORIGIN_PREFIX)) {
      if (refName === ORIGIN_MAIN) originMain = commit;
      else if (refName.toLowerCase() === ORIGIN_MAIN) originMainCaseVariant = true;
      const name = refName.slice(ORIGIN_PREFIX.length);
      if (name && commit !== null) originBranches.push({ name, commit });
    }
  }
  if (originHead === null) {
    // Not listed by for-each-ref: absent, or a dangling symbolic ref whose target does not exist.
    const symbolic = await gitPlumbing(repo, ['symbolic-ref', '--quiet', '--', ORIGIN_HEAD]);
    if (symbolic.code === 0)
      originHead = { commit: null, target: decodeGitText(symbolic.stdout).trim() };
    else if (symbolic.code !== 1) throw new VerifyRefusal('git_failed');
  }
  if (validOriginHead(originHead) === null) {
    // Only when a case variant of `main` exists (e.g. `Main`) and origin/HEAD is absent or invalid,
    // ask Git itself so loose refs on case-insensitive filesystems match `resolveCommit` without
    // folding packed refs or Linux.
    if (originMain === null && originMainCaseVariant)
      originMain = await resolveCommit(repo, ORIGIN_MAIN).catch(() => null);
    if (originMain === null && localMain === null && localMainCaseVariant)
      localMain = await resolveCommit(repo, LOCAL_MAIN).catch(() => null);
  }
  return { originHead, originMain, localMain, originBranches };
}

function validOriginHead(
  originHead: SiteRefs['originHead'],
): { readonly name: string; readonly commit: string } | null {
  if (originHead === null) return null;
  const { commit, target } = originHead;
  if (!commit || !target.startsWith(ORIGIN_PREFIX)) return null;
  const name = target.slice(ORIGIN_PREFIX.length);
  return isBranchName(name) ? { name, commit } : null;
}

/**
 * Per-call configuration reader: reads each commit's `temrax.config.json` at most once (mode-checked
 * regular blob via `ls-tree` + `cat-file --batch`), keeping nothing between top-level calls.
 */
function createConfigReader(repo: GitRepository) {
  const cache = new Map<string, ConfigRead>();
  return async (commit: string): Promise<ConfigRead> => {
    const cached = cache.get(commit);
    if (cached !== undefined) return cached;
    let outcome: ConfigRead;
    try {
      if (!OBJECT_ID.test(commit)) throw new ConfigRefusal('unsupported_source');
      const listed = await gitPlumbing(repo, [
        'ls-tree',
        '-z',
        '--full-tree',
        commit,
        '--',
        CONFIG_FILE,
      ]);
      if (listed.code !== 0) throw new VerifyRefusal('git_failed');
      const entries = decodeGitText(listed.stdout)
        .split('\0')
        .filter((entry) => entry.length > 0);
      const match =
        entries.length === 1
          ? /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t(.*)$/su.exec(entries[0]!)
          : null;
      if (!match || match[2] !== CONFIG_FILE) {
        outcome = { kind: 'absent' };
      } else {
        const bytes = await readBlobOrAbsent(repo, match[1]!);
        if (bytes === null) {
          outcome = { kind: 'absent' };
        } else {
          let text: string;
          try {
            text = utf8.decode(bytes);
          } catch {
            throw new ConfigRefusal('invalid_document', 'project');
          }
          const config = resolveConfig({ project: text });
          evidenceSettings(config);
          outcome = { kind: 'ok', config };
        }
      }
    } catch (error) {
      outcome = { kind: 'error', error };
    }
    cache.set(commit, outcome);
    return outcome;
  };
}

function rawPinnedHostFrom(read: ConfigRead): string | null {
  if (read.kind !== 'ok') return null;
  const { config } = read;
  if (
    config.schemaVersion === 10 &&
    config.githubHost !== undefined &&
    config.githubHost !== publicHost
  )
    return config.githubHost;
  return null;
}

function hostFrom(read: ConfigRead): string | undefined {
  if (read.kind === 'absent') return undefined;
  if (read.kind === 'error') throw read.error;
  return configuredHost(read.config);
}

/** Explicit configuration and an enclosing checkout must agree before doctor asks GitHub. */
export function doctorHost(configs: readonly EffectiveConfig[], checkout?: string) {
  const pins = new Set<string>();
  if (checkout !== undefined) pins.add(checkout);
  for (const config of configs)
    if (config.schemaVersion === 10 && config.githubHost !== undefined) pins.add(config.githubHost);
  if (pins.size > 1)
    throw new CliRefusal(
      'github_host_mismatch',
      'The checkout and settings must name the same GitHub host.',
    );
  return pins.values().next().value ?? publicHost;
}

export function queueServer(remote: string) {
  if (remote.startsWith('https://'))
    singleUserOnly(new URL(remote).hostname, 'The queue server check');
  return publicHost;
}

export const publicHost = 'github.com';
export const teamHostMessage =
  'The team check works on github.com only. Remove `teamCheck`, or use Temrax there without it.';

export function refuseTeamHost(): never {
  throw new CliRefusal('team_check_host', teamHostMessage);
}

export function singleUserOnly(
  host: string,
  feature: 'Team mode' | 'The GitHub App' | 'The queue server check',
) {
  if (host !== publicHost)
    throw new CliRefusal(
      'enterprise_unsupported',
      feature + ' is unavailable on GitHub Enterprise.',
    );
}

async function hostAt(repo: GitRepository, commit: string) {
  if (!(await fileBlob(repo, commit, CONFIG_FILE))) return undefined;
  return configuredHost((await baseConfiguration(repo, commit)).config);
}

async function findPinnedInSnapshot(
  refs: SiteRefs,
  readConfig: ReturnType<typeof createConfigReader>,
): Promise<{ readonly name: string; readonly commit: string; readonly host: string } | null> {
  const head = validOriginHead(refs.originHead);
  if (head !== null) {
    const host = rawPinnedHostFrom(await readConfig(head.commit));
    return host !== null ? { name: head.name, commit: head.commit, host } : null;
  }
  const seen = new Set<string>();
  const primary = refs.originMain ?? refs.localMain;
  if (primary !== null) {
    seen.add(primary);
    const host = rawPinnedHostFrom(await readConfig(primary));
    if (host !== null) return { name: 'main', commit: primary, host };
    // Never fall through to local refs/heads/main (which may be HEAD) when origin/main exists,
    // while still checking other fetched refs/remotes/origin/* (such as an Enterprise trunk).
  }
  for (const { name, commit } of refs.originBranches) {
    if (seen.has(commit)) continue;
    seen.add(commit);
    const host = rawPinnedHostFrom(await readConfig(commit));
    if (host !== null) return { name, commit, host };
  }
  return null;
}

/**
 * Single owner for checking whether a repository already pins a GitHub Enterprise host
 * (`githubHost`). When `origin/HEAD` resolves validly to a remote branch, its pin is decisive
 * (preventing unrelated feature branches from hijacking non-GitHub checkouts). Otherwise checks
 * `origin/main`, `main`, and fetched `refs/remotes/origin/*` tips (such as an Enterprise `trunk`
 * checkout). Never reads HEAD or the working tree.
 */
export async function pinnedGithubHost(repo: GitRepository): Promise<string | null> {
  try {
    const refs = await readSiteRefs(repo);
    const readConfig = createConfigReader(repo);
    return (await findPinnedInSnapshot(refs, readConfig))?.host ?? null;
  } catch {
    // Non-Git or unreadable repositories have no Enterprise pin.
    return null;
  }
}

export async function checkQueueMirror(remote: string, git: string, base: string) {
  if (remote.startsWith('https://')) return; // Checked on the fetched parent by queueSubjectSeams.
  await checkQueueBase({ repository: remote, git }, base);
}

export async function checkQueueBase(repo: GitRepository, base: string) {
  singleUserOnly((await hostAt(repo, base)) ?? publicHost, 'The queue server check');
}

async function safeOriginHost(repo: GitRepository): Promise<string | null> {
  try {
    const answer = await gitPlumbing(repo, ['config', '--get-all', 'remote.origin.url']);
    if (answer.code !== 0) return null;
    const urls = decodeGitText(answer.stdout)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (urls.length !== 1) return null;
    const raw = urls[0]!;
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw)) {
      const host = new URL(raw).hostname.toLowerCase();
      return /^[a-z0-9.-]+$/u.test(host) ? host : null;
    }
    const scp = /^(?:[^@/\s]+@)?([a-z0-9.-]+):[^/]/iu.exec(raw);
    return scp ? scp[1]!.toLowerCase() : null;
  } catch {
    return null;
  }
}

function hostMismatchMessage(
  expected: string,
  actual: string | null,
  subject: string,
  options: {
    readonly confirm?: string;
    readonly pinned: boolean;
    readonly isInit: boolean;
  },
): string {
  if (options.confirm !== undefined && options.confirm !== expected && actual === expected)
    return `${subject} requires a single origin on ${expected} (this repository pins ${expected}, not ${options.confirm}). Check "git remote -v" or omit --github-host.`;
  if (actual !== null && actual !== expected) {
    if (options.isInit && !options.pinned)
      return `${subject} requires a single origin on ${expected}, but origin points to ${actual}. Check "git remote -v" or pass --github-host ${actual}.`;
    if (options.pinned)
      return `${subject} requires a single origin on ${expected}, but origin points to ${actual}. Check "git remote -v" or update githubHost on the default branch.`;
    return `${subject} requires a single origin on ${expected}, but origin points to ${actual}. Check "git remote -v" or use a command supported on non-GitHub hosts (init, verify run, deliver, observe, ui).`;
  }
  return `${subject} requires a single origin on ${expected}, but no single origin remote was found. Check "git remote -v".`;
}

export async function checkTipHost(repo: GitRepository, tip: string, expected: string) {
  // A public checkout may still need to fetch the tip. Never proceed on an unverified Enterprise pin.
  if (!(await resolveCommit(repo, tip))) {
    if (expected === publicHost) return;
    throw new CliRefusal(
      'github_host_unavailable',
      'Fetch the current default branch and refresh origin/HEAD.',
    );
  }
  let pinned;
  try {
    pinned = (await hostAt(repo, tip)) ?? publicHost;
  } catch (error) {
    if (error instanceof ConfigRefusal) {
      const message = baseCure('configuration_refused', { code: error.code });
      if (message) throw new CliRefusal('base_changed', message);
    }
    throw error;
  }
  if (pinned !== expected)
    throw new CliRefusal(
      'github_host_mismatch',
      `The default branch pins GitHub host ${pinned}, so this GitHub command requires a single origin on ${pinned} (expected ${expected}). Check "git remote -v" and fetch the default branch.`,
    );
}

function configuredHost(config: EffectiveConfig) {
  const host = config.schemaVersion === 10 ? (config.githubHost ?? publicHost) : publicHost;
  if (operationSettings(config).mode === 'team') singleUserOnly(host, 'Team mode');
  const gate = queueGateStage(config);
  if (gate.stage !== 'absent') singleUserOnly(host, 'The queue server check');
  return host;
}

export interface InitSite {
  readonly confirm?: string;
  readonly team?: boolean;
}

// Never take a host from HEAD, the working tree or a caller's proposed base.
export async function githubSite(
  repo: GitRepository,
  purpose: 'api' | 'checkout' | 'local' | InitSite = 'api',
) {
  const init = typeof purpose === 'object' ? purpose : undefined;
  if (init?.confirm !== undefined && !isGithubHost(init.confirm))
    throw new CliRefusal(
      'invalid_option',
      'Use a lowercase hostname without a scheme, port or path for --github-host.',
    );
  try {
    const refs = await readSiteRefs(repo);
    const readConfig = createConfigReader(repo);
    let name: string;
    let commit: string | null;
    if (refs.originHead !== null) {
      // A clone records the default in origin/HEAD. A broken or redirected reference must not fall
      // back to another branch.
      const head = validOriginHead(refs.originHead);
      if (head === null)
        throw new CliRefusal(
          'github_host_unavailable',
          'Refresh origin/HEAD and the default branch.',
        );
      ({ name, commit } = head);
    } else {
      // Repositories set up without a clone may have no remote HEAD.
      const pinned = await findPinnedInSnapshot(refs, readConfig);
      if (pinned !== null) {
        ({ name, commit } = pinned);
      } else {
        name = 'main';
        commit = refs.originMain ?? refs.localMain;
      }
    }
    const configured = commit ? hostFrom(await readConfig(commit)) : undefined;
    const remote = await githubRemote(repo);
    if (init?.team && !configured && remote && remote.host !== publicHost) refuseTeamHost();
    if (init && !configured && remote && remote.host !== publicHost && init.confirm === undefined)
      throw new CliRefusal(
        'github_host_confirmation',
        `Found ${remote.host} on origin. If you trust it, run temrax init --github-host ${remote.host}.`,
      );
    const expected = configured ?? init?.confirm ?? publicHost;
    // Local observation on an unpinned non-GitHub host falls back to generic host identity.
    if (purpose === 'local' && expected === publicHost && remote && remote.host !== publicHost) {
      return { host: publicHost, name: null, hostBranch: undefined };
    }
    // Explicit adapters also work with a local records repository without a remote.
    // A malformed or repeated origin must never silently select the public service.
    if (
      (remote === null && purpose === 'api') ||
      (remote && remote.host !== expected) ||
      (!remote && expected !== publicHost) ||
      (init?.confirm !== undefined && (init.confirm !== expected || !remote))
    ) {
      const actual = remote?.host ?? (await safeOriginHost(repo));
      const subject =
        init?.confirm !== undefined
          ? `temrax init --github-host ${init.confirm}`
          : 'This GitHub operation';
      throw new CliRefusal(
        'github_host_mismatch',
        hostMismatchMessage(expected, actual, subject, {
          confirm: init?.confirm,
          pinned: configured !== undefined,
          isInit: init !== undefined,
        }),
      );
    }
    return {
      host: expected,
      name: remote?.name ?? null,
      hostBranch: configured && configured !== publicHost ? name : undefined,
    };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    if (error instanceof ConfigRefusal && error.code === 'team_check_host') refuseTeamHost();
    // Checkout commands report the same base error even when host selection detects it first.
    if (purpose === 'checkout' && error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        baseCure('configuration_refused', { code: error.code }) ?? error.code,
      );
    if (
      init &&
      error instanceof ConfigRefusal &&
      error.code !== 'source_unavailable' &&
      error.code !== 'unsupported_source'
    )
      throw new CliRefusal(
        'init_conflict',
        'Check temrax.config.json on the default branch before running temrax init again.',
      );
    throw new CliRefusal(
      'github_host_unavailable',
      'Check the configuration on the default branch and the origin of this repository.',
    );
  }
}
