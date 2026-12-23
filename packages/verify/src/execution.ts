// Execution of an admitted verification plan (REQ-VERIFY-007, -011, -013; claims 9 and 18; record
// 0004 decisions 5, 6 and 11; record 0007 decision 8). Each obligation runs through the slot API and
// so through the supervisor, with exactly the bound environment; each dispatch is journalled before
// its command starts, and on a recorded completion it gets a step record with its receipt. What the
// supervisor reported (the outcome class, a helper failure, a stop, the environment) is kept beside
// it. One check decides before and after every dispatch whether the run still has what the binding
// names: head, tree, no foreign file, the environment and the tools. A run never turns green without
// usable results or cases, never retries a helper, supervisor or slot failure, and stops at red
// evidence or at any end it cannot confirm.
import { createHash } from 'node:crypto';
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import {
  lstat,
  readdir,
  readFile,
  readlink,
  rm,
  statfs,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { disposableFolder } from '@temrax/supervisor/host';
import {
  readEvidence,
  type EvidenceStore,
  type Qualification,
  type RunnerEvidence,
  type StackAdapter,
} from '@temrax/core/evidence';
import { caseReportRefusal } from './case-comparison.ts';
import { caseDiagnostics } from './case-observations.ts';
import {
  prepareFailureCheck,
  type CasePlan,
  type FailureCheck,
  type ListRefusal,
} from './known-failing.ts';
import type { StepReport } from '@temrax/schema/stack-protocol';
import type {
  BasePlan,
  CaseCounts,
  ContractHead,
  Dispatch,
  PlanBinding,
  StepBody,
  StepRecord,
} from '@temrax/schema/verify';
import { SlotRefusal, type Hold, type RunOutcome, type Slots } from '@temrax/slots';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import type { Admission } from './admission.ts';
import { readApproval, type ApprovalStore } from './approval-store.ts';
import { canonicalJson, checkedRecord, recordDigest, sha256 } from './canonical.ts';
import {
  executionRecordText,
  type ExecutionOutcome,
  type ExecutionRecordV2,
  type HelperIdentity,
  type PolicyState,
} from './execution-record.ts';
import {
  commitIndex,
  isTreeIntact,
  isWorkingTreeClean,
  resolveCommit,
  runBounded,
  trackedEntries,
  TREE_WALK_CONCURRENCY,
  untrackedEntries,
  type CommitIndex,
  type GitRepository,
  type TrackedEntry,
} from './git.ts';
import { createJournal, type JournalWriter } from './journal.ts';
import { scopeCovers } from './scope.ts';
import {
  newerFailure,
  appendReuseList,
  chooseOriginal,
  grantCovers,
  indexJournals,
  recordedCompletion,
  resumedOriginals,
  type IndexedDispatch,
  type ReuseGrant,
  type ReuseRefusal,
  type RunDispatch,
} from './reuse.ts';

/** How the core starts a step's `tool`: an absolute executable and its leading arguments. */
export interface ToolCommand {
  readonly executable: string;
  readonly args: readonly string[];
}
/** One admitted step with what the stack adapter's `steps` answer said about it. */
export interface Obligation {
  readonly step: StepBody;
  readonly qualification: Qualification;
  readonly report: StepReport | null;
}
/** What the entry layer knows about the host the steps run on. */
export interface ExecutionHost {
  readonly platform: string;
  readonly arch: string;
  /** SHA-256 pseudonym of the host. */
  readonly host: string;
  /** The helper the supervisor runs the hold's jobs with, from its records, or `null`. */
  helper(acquisition: string): HelperIdentity | null;
  /** Application-control state (`policyContext()` on Windows), `null` elsewhere. */
  policy(): PolicyState | null;
}
export type AdmittedPlan = Extract<Admission, { outcome: 'admitted' }>;
export interface ExecutionInput {
  /** When supplied by the CLI, installed test reporters share this private directory with the adapter. */
  readonly reports?: {
    readonly root: string;
    bind(root: string, obligation: Obligation): readonly string[] | null;
  };
  /** 32 lowercase hex digits, new for each run. */
  readonly run: string;
  readonly admission: AdmittedPlan;
  /** Exactly one per admitted step. */
  readonly obligations: readonly Obligation[];
  /** The checkout of the bound tree, and the Git executable that reads it. */
  readonly checkout: GitRepository;
  /** The trusted stack adapter bound to the same tree; it reads the reports into evidence. */
  readonly adapter: StackAdapter;
  readonly slots: Slots;
  /**
   * The environment profile: tools by name and the explicit environment of every step. A command
   * receives exactly this environment and its resources' run environment, nothing inherited.
   */
  readonly tools: ReadonlyMap<string, ToolCommand>;
  /**
   * Project tools the run bound to their installed launchers (row M7.6n), by step tool name: apart
   * from the profile, which the plan binds and which holds only the base's tools. A step's tool is
   * looked up in the profile first; one in neither is unresolved and its obligation blocks.
   */
  readonly launchers?: ReadonlyMap<string, ToolCommand>;
  readonly environment: Readonly<Record<string, string>>;
  readonly store: EvidenceStore;
  /** Absolute folder of the run journals, outside the checkout. */
  readonly journal: string;
  readonly host: ExecutionHost;
  readonly signal?: AbortSignal;
  /**
   * The admitted plan's records, read from the approval store by the binding's digests; reuse and
   * known-failing steps need them, and their digests must be the binding's.
   */
  readonly records?: {
    readonly basePlan: BasePlan;
    readonly contract: ContractHead;
    readonly approvals: ApprovalStore;
  };
  /**
   * Reuse of original results (claim 3): only with a tier-3 `grant` from the installation's
   * protected configuration that covers the base plan's stack adapter; `resume` limits the
   * originals to that earlier run. Absent, or without a covering grant, every obligation runs fresh.
   */
  readonly reuse?: { readonly grant: ReuseGrant | null; readonly resume: string | null };
  /** Request exact runner results for list use or an aggregate refresh. */
  readonly knownFailing?: FailureCheck;
  /** The clock; the system clock by default. */
  readonly now?: () => Date;
}

/** Why an obligation did not pass without red evidence; the plan stays as it is. */
export type BlockReason =
  | 'runner_unqualified'
  | 'capture_unproven'
  | 'window_required'
  | 'tool_unresolved'
  | 'output_unsafe'
  | 'no_results'
  | 'unmatched_case'
  | 'interrupted'
  | 'slot_refused'
  | 'tree_changed'
  | 'profile_changed'
  /** A step that needs the window got a hold that is not the window (REQ-VERIFY-023). */
  | 'window_missing'
  /** The evidence store refused a write; nothing more runs (fail closed). */
  | 'evidence_unwritable';
/** One dispatch of an obligation, as journalled. */
export interface Attempt {
  readonly attempt: 1 | 2;
  readonly sequence: number;
  /** Digests in the evidence store: the dispatch record, the execution record, the step record. */
  readonly dispatch: string;
  readonly execution: string;
  readonly record: string | null;
  readonly outcome: ExecutionOutcome;
}
export type ObligationResult =
  | {
      readonly step: string;
      readonly outcome: 'passed';
      readonly attempts: readonly Attempt[];
      /** The reused step record and the original it names, when the result was taken over. */
      readonly reused: {
        readonly record: string;
        readonly original: string;
        readonly run: string;
      } | null;
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly step: string;
      readonly outcome: 'failed';
      readonly reason?: 'unmatched_case';
      readonly attempts: readonly Attempt[];
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly step: string;
      readonly outcome: 'blocked';
      readonly reason: BlockReason;
      readonly attempts: readonly Attempt[];
    }
  | { readonly step: string; readonly outcome: 'not_run' }
  /** A known-failing step no criterion, risk, changed test or affected group protects: not run. */
  | { readonly step: string; readonly outcome: 'known_failing' };
/**
 * Whether reuse was considered: `granted` (a covering tier-3 grant and a readable journal folder),
 * else why every obligation ran fresh; `fresh` names each obligation's reason when it was.
 */
export interface ReuseSummary {
  readonly state: 'granted' | 'not_requested' | 'tier_unqualified' | 'journal_unreadable';
  readonly fresh: readonly { readonly step: string; readonly reason: ReuseRefusal }[];
}
/** The run's verdict in the reasons of the verify result format (REQ-VERIFY-021). */
export type RunVerdict =
  | { readonly verdict: 'passed'; readonly reason: null }
  | { readonly verdict: 'failed'; readonly reason: 'red_evidence' }
  | {
      readonly verdict: 'blocked';
      readonly reason:
        | 'runner_unqualified'
        | 'window_missing'
        | 'no_results'
        | 'interrupted'
        | 'stale_plan'
        | 'uncovered';
    };
/** A slot hold whose release was refused: its job directory stays, with the refusal's cause. */
export interface ReleaseFailure {
  readonly acquisition: string;
  /** The slot API's refusal code, or `null` for anything else it threw. */
  readonly code: string | null;
  readonly helper: HelperFailureRecord | null;
}
export type ExecutionRun =
  | ({
      readonly outcome: 'executed';
      readonly run: string;
      /** The journal file of this run. */
      readonly journal: string;
      readonly obligations: readonly ObligationResult[];
      readonly exactAggregate?: boolean;
      readonly detailUnavailable?: readonly string[];
      readonly observations?: ReturnType<typeof caseDiagnostics>['observations'];
      /** Slot holds left with an unconfirmed end or a refused release: they stay locked. */
      readonly locked: readonly string[];
      /** Releases the slot API refused; any makes the run `blocked` (`interrupted`). */
      readonly releases: readonly ReleaseFailure[];
      readonly reuse: ReuseSummary;
      /** Untracked folders created during the run that were empty at its end and removed. */
      readonly removedEmptyFolders?: readonly string[];
    } & RunVerdict)
  | {
      readonly outcome: 'refused';
      readonly reason:
        | ListRefusal
        | 'unbound_obligations'
        | 'unbound_records'
        | 'profile_mismatch'
        | 'tree_changed'
        | 'journal_inside_checkout';
    };

const runPattern = /^[0-9a-f]{32}$/u;
const maximumReportBytes = 64 * 1024 * 1024;
const order: Readonly<Record<StepBody['class'], number>> = { build: 0, static: 1, test: 2 };

const sortedEntries = (values: Readonly<Record<string, string>>) =>
  Object.keys(values)
    .sort()
    .map((name) => [name, sha256(values[name]!)]);

function fileDigest(path: string): string {
  if (!lstatSync(path).isFile()) throw new TypeError('A tool file must be a regular file');
  return sha256(readFileSync(path));
}

function toolDigest(tool: ToolCommand): string {
  if (!isAbsolute(tool.executable)) throw new TypeError('A tool executable must be absolute');
  const files = tool.args.filter((arg) => isAbsolute(arg)).map((arg) => [arg, fileDigest(arg)]);
  return sha256(
    canonicalJson({ executable: fileDigest(tool.executable), args: [...tool.args], files }),
  );
}

/**
 * The digest of an environment profile: every variable by name with the SHA-256 of its value, and
 * every tool with the SHA-256 of its executable and of each absolute file among its arguments, read
 * now. The binding's `profile` must be this digest before every dispatch: a plan approved for one
 * profile never runs with another, and a tool file changed during the run stops it.
 */
export function environmentProfileDigest(
  environment: Readonly<Record<string, string>>,
  tools: ReadonlyMap<string, ToolCommand>,
): string {
  const toolDigests = [...tools.keys()].sort().map((name) => [name, toolDigest(tools.get(name)!)]);
  return sha256(canonicalJson({ environment: sortedEntries(environment), tools: toolDigests }));
}

function isInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}

const local = (checkout: string, path: string) => join(checkout, ...path.split('/'));
const trimmed = (path: string) => (path.endsWith('/') ? path.slice(0, -1) : path);
// Paths compared as a case-insensitive file system would: a name that differs only in case or
// Unicode form from a tracked one names the same file there.
const folded = (path: string) => path.normalize('NFC').toLowerCase();

/**
 * Whether an output or report path may be removed and written right now: no tracked entry has its
 * name or lies below it (compared without regard to case or Unicode form), and every entry on its
 * way that exists is exactly what its name says: no link or junction, no file where a folder must
 * be, and a real path inside the checkout that equals its name (no case or short-name alias).
 */
function pathIsSafe(checkout: string, tracked: readonly TrackedEntry[], path: string): boolean {
  const own = trimmed(path);
  if (own.length === 0) return false;
  const key = folded(own);
  if (
    tracked.some((entry) => folded(entry.path) === key || folded(entry.path).startsWith(key + '/'))
  )
    return false;
  let root: string;
  try {
    root = realpathSync.native(checkout);
  } catch {
    return false;
  }
  const parts = own.split('/');
  for (let index = 1; index <= parts.length; index += 1) {
    const name = parts.slice(0, index).join('/');
    const entry = local(checkout, name);
    let status;
    try {
      status = lstatSync(entry);
    } catch (error) {
      // Nothing exists from here on: nothing can redirect a removal or a write below it.
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (status.isSymbolicLink()) return false;
    if (index < parts.length && !status.isDirectory()) return false;
    try {
      if (relative(root, realpathSync.native(entry)).split(sep).join('/') !== name) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const RACY_WINDOW_NS = 2_000_000_000n;
const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const STREAM_HASH_THRESHOLD = 4 * 1024 * 1024;
const IGNORE_WALK_BUDGET = 100_000;

// Linux statfs magic numbers for local POSIX filesystems with kernel-maintained ctime and
// nanosecond timestamps. Ext2/ext3 share 0xef53 with ext4 and are rejected by the per-file
// sub-second ctime check (and live probe when tmpdir shares the device). Network mounts (NFS,
// SMB/CIFS, 9p), FUSE/virtiofs and non-POSIX filesystems (FAT, exFAT, NTFS) are excluded so
// they always read every file in full.
const LINUX_LOCAL_POSIX_FS_MAGIC: ReadonlySet<number> = new Set([
  0xef53, // ext4 (ext2/ext3 rejected by sub-second ctime guard)
  0x58465342, // xfs
  0x9123683e, // btrfs
  0x01021994, // tmpfs
  0x794c7630, // overlayfs
  0xf2f52010, // f2fs
  0x2fc12fc1, // zfs
  0xca451a4e, // bcachefs
]);

/** One cached SHA-256 of an ignored regular file within a single verification run (memory only). */
export interface CachedFileHash {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly mode: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  /** Wall-clock scan start time (ns) captured before the file was hashed. */
  readonly verifiedAtNs: bigint;
  readonly digest: string;
}

/** Injectable hooks for deterministic tests of the per-run ignored-file hash cache. */
export interface IgnoredHashCacheOptions {
  readonly platform?: NodeJS.Platform;
  readonly clockNs?: () => bigint;
  readonly lstatFile?: (path: string) => Promise<BigIntStats>;
  readonly readFileDigest?: (path: string, size: bigint) => Promise<string>;
  readonly checkDevice?: (dev: bigint, filePath: string, checkoutRoot: string) => Promise<boolean>;
}

/** Per-run in-memory cache of ignored regular-file digests (POSIX only; never persisted on disk). */
export interface IgnoredHashCache {
  readonly platform: NodeJS.Platform;
  readonly clockNs: () => bigint;
  readonly lstatFile: (path: string) => Promise<BigIntStats>;
  readonly readFileDigest: (path: string, size: bigint) => Promise<string>;
  readonly customFs: boolean;
  readonly resolvedDevices: Map<bigint, boolean>;
  readonly entries: Map<string, CachedFileHash>;
  deviceSupportsStatCache(dev: bigint, filePath: string, checkoutRoot: string): Promise<boolean>;
}

async function hashFileBytes(filePath: string, size: bigint): Promise<string> {
  if (size <= BigInt(STREAM_HASH_THRESHOLD)) return sha256(await readFile(filePath));
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function probeCtimeMovement(
  checkoutRoot: string,
  targetDev: bigint,
): Promise<'verified' | 'other_device' | 'unsupported'> {
  let homeReal: string;
  try {
    homeReal = realpathSync.native(homedir());
  } catch {
    return 'unsupported';
  }
  // Never create probe files inside the checkout (e.g. when HOME points inside it).
  if (isInside(checkoutRoot, homeReal) || isInside(homeReal, checkoutRoot)) return 'other_device';
  let probeDir: string | null = null;
  try {
    probeDir = disposableFolder('temrax-verify-index');
    const dirStat = await lstat(probeDir, { bigint: true });
    if (dirStat.dev !== targetDev) return 'other_device';
    const probeFile = join(probeDir, 'probe');
    await writeFile(probeFile, 'x');
    const before = await lstat(probeFile, { bigint: true });
    if (before.ino === 0n) return 'unsupported';
    // Backdate mtime by 10 seconds: on a filesystem with kernel-maintained ctime,
    // updating inode metadata moves ctime forward even while mtime moves backward.
    const backdatedSeconds = Number(before.mtimeNs / NANOSECONDS_PER_SECOND) - 10;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 25));
      await utimes(probeFile, backdatedSeconds, backdatedSeconds);
      const after = await lstat(probeFile, { bigint: true });
      const hasSubSecond =
        before.ctimeNs % NANOSECONDS_PER_SECOND !== 0n ||
        after.ctimeNs % NANOSECONDS_PER_SECOND !== 0n;
      if (after.mtimeNs < before.mtimeNs && after.ctimeNs > before.ctimeNs && hasSubSecond)
        return 'verified';
    }
    return 'unsupported';
  } catch {
    return 'unsupported';
  } finally {
    if (probeDir !== null) await rm(probeDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function defaultCheckDevice(
  platform: NodeJS.Platform,
  dev: bigint,
  filePath: string,
  checkoutRoot: string,
): Promise<boolean> {
  // Only Linux and macOS may use the in-run stat cache; Windows (forgeable NTFS ChangeTime) and
  // unknown operating systems always hash every byte in full.
  if (platform !== 'linux' && platform !== 'darwin') return false;
  if (platform === 'linux') {
    let fsType: number;
    try {
      fsType = Number((await statfs(filePath)).type);
    } catch {
      return false;
    }
    if (!LINUX_LOCAL_POSIX_FS_MAGIC.has(fsType)) return false;
    const probe = await probeCtimeMovement(checkoutRoot, dev);
    return probe !== 'unsupported';
  }
  // On macOS, statfs.type is not a fixed magic constant; reject external/network mounts under
  // /Volumes/ (including via symlinks) and require a live ctime-movement + sub-second probe in a
  // private disposable folder outside the checkout on the same device.
  try {
    if (realpathSync.native(filePath).startsWith('/Volumes/')) return false;
  } catch {
    return false;
  }
  return (await probeCtimeMovement(checkoutRoot, dev)) === 'verified';
}

export function createIgnoredHashCache(options: IgnoredHashCacheOptions = {}): IgnoredHashCache {
  const platform = options.platform ?? process.platform;
  const clockNs = options.clockNs ?? (() => BigInt(Date.now()) * 1_000_000n);
  const customFs = options.lstatFile !== undefined || options.readFileDigest !== undefined;
  const lstatFile = options.lstatFile ?? ((path: string) => lstat(path, { bigint: true }));
  const readFileDigest = options.readFileDigest ?? hashFileBytes;
  const checkDevice =
    options.checkDevice ??
    ((dev: bigint, filePath: string, checkoutRoot: string) =>
      defaultCheckDevice(platform, dev, filePath, checkoutRoot));
  const devices = new Map<bigint, Promise<boolean>>();
  const resolvedDevices = new Map<bigint, boolean>();
  return {
    platform,
    clockNs,
    lstatFile,
    readFileDigest,
    customFs,
    resolvedDevices,
    entries: new Map(),
    deviceSupportsStatCache(dev: bigint, filePath: string, checkoutRoot: string) {
      if (platform !== 'linux' && platform !== 'darwin') {
        resolvedDevices.set(dev, false);
        return Promise.resolve(false);
      }
      let cached = devices.get(dev);
      if (cached === undefined) {
        cached = checkDevice(dev, filePath, checkoutRoot)
          .catch(() => false)
          .then((ok) => {
            resolvedDevices.set(dev, ok);
            return ok;
          });
        devices.set(dev, cached);
      }
      return cached;
    },
  };
}

function isCacheableStat(stat: BigIntStats, scanStartNs: bigint): boolean {
  if (!stat.isFile()) return false;
  if (stat.ino === 0n) return false;
  // Require sub-second ctime resolution and a ctime that has not lagged behind mtime.
  if (stat.ctimeNs % NANOSECONDS_PER_SECOND === 0n) return false;
  if (stat.ctimeNs < stat.mtimeNs) return false;
  const cutoff = scanStartNs - RACY_WINDOW_NS;
  return stat.mtimeNs < cutoff && stat.ctimeNs < cutoff;
}

function sameStat(cached: CachedFileHash, stat: BigIntStats): boolean {
  return (
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.mode === stat.mode &&
    cached.size === stat.size &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs
  );
}

function isUncacheablePath(
  relPath: string,
  nonIgnored: ReadonlySet<string>,
  writtenFolded: readonly string[],
  reportsFolded: readonly string[],
): boolean {
  if (nonIgnored.has(relPath)) return true;
  const slash = relPath.lastIndexOf('/');
  const base = slash === -1 ? relPath : relPath.slice(slash + 1);
  if (base.charCodeAt(0) === 46 /* '.' */) {
    const foldedBase = folded(base);
    if (foldedBase === '.gitignore' || foldedBase === '.gitattributes') return true;
  }
  if (writtenFolded.length === 0 && reportsFolded.length === 0) return false;
  const key = folded(relPath);
  for (const path of writtenFolded) {
    if (key === path || key.startsWith(path + '/')) return true;
  }
  for (const path of reportsFolded) {
    if (key === path || key.startsWith(path + '/')) return true;
  }
  return false;
}

async function drainQueue<T>(
  queue: T[],
  limit: number,
  work: (item: T) => Promise<void>,
): Promise<void> {
  let active = 0;
  let failed = false;
  let failure: unknown = null;
  await new Promise<void>((resolve, reject) => {
    const pump = () => {
      if (failed) {
        if (active === 0) reject(failure);
        return;
      }
      while (active < limit && queue.length > 0) {
        const item = queue.pop()!;
        active += 1;
        work(item).then(
          () => {
            active -= 1;
            pump();
          },
          (error) => {
            active -= 1;
            if (!failed) {
              failed = true;
              failure = error;
            }
            pump();
          },
        );
      }
      if (active === 0 && queue.length === 0) resolve();
    };
    pump();
  });
}

/**
 * Whether an untracked folder holds a `.gitignore` file at any depth, compared without regard to
 * case or Unicode form (a case-insensitive file system opens `.GITIGNORE` as `.gitignore`). A
 * folder too large to walk or unreadable counts as holding one (fail closed).
 */
async function holdsIgnoreFileFolder(checkout: string, entry: string): Promise<boolean> {
  const name = entry.replace(/\/$/u, '');
  const root = local(checkout, name);
  let remaining = IGNORE_WALK_BUDGET;
  let found = false;
  const queue: string[] = [root];
  await drainQueue(queue, TREE_WALK_CONCURRENCY, async (folder) => {
    if (found) return;
    let dirents;
    try {
      dirents = await readdir(folder, { withFileTypes: true });
    } catch {
      found = true;
      return;
    }
    for (const child of dirents) {
      if (found) return;
      if ((remaining -= 1) < 0) {
        found = true;
        return;
      }
      if (folded(child.name) === '.gitignore') {
        found = true;
        return;
      }
      const path = join(folder, child.name);
      if (child.isDirectory()) {
        queue.push(path);
      } else if (!child.isFile() && !child.isSymbolicLink()) {
        try {
          if ((await lstat(path)).isDirectory()) queue.push(path);
        } catch {
          found = true;
          return;
        }
      }
    }
  });
  return found;
}

export interface ScannedDirNode {
  readonly childDirs: readonly string[];
  readonly hasOther: boolean;
}

export interface UntrackedScanOptions {
  readonly cache?: IgnoredHashCache | null;
  /** Exact non-ignored untracked file paths from `CommitIndex.untrackedFiles()`; `null` disables caching. */
  readonly nonIgnored?: ReadonlySet<string> | null;
  readonly written?: ReadonlySet<string>;
  readonly reports?: readonly string[];
  /** New untracked folder entries (ending in `/`) whose contents must be checked for `.gitignore`. */
  readonly ignoreCheckFolders?: ReadonlySet<string>;
  /** Per-folder entry budget for `ignoreCheckFolders` (defaults to `100_000`; fail closed above). */
  readonly ignoreWalkBudget?: number;
  /** When true, aborting a failing ignore-checked subtree reports `ignoreFileFound` without throwing. */
  readonly stopOnIgnoreFile?: boolean;
  /** When true, record every walked untracked directory and its child structure for empty-folder cleanup. */
  readonly trackDirs?: boolean;
}

export interface UntrackedScanResult {
  readonly digest: string;
  readonly unbound: boolean;
  readonly ignoreFileFound: boolean;
  readonly dirNodes?: ReadonlyMap<string, ScannedDirNode>;
}

/**
 * Computes the digest of every untracked file in the checkout (ignored or not) except the step's
 * own outputs and report (`own`), while optionally folding `holdsIgnoreFile` checks for new
 * unignored folders into the same bounded async walk. On Linux and macOS, settled ignored regular
 * files on verified local POSIX filesystems may reuse their in-run cached SHA-256 when all six
 * stat fields `(dev, ino, mode, size, mtimeNs, ctimeNs)` match outside the 2-second racy window;
 * on Windows every byte is always read and hashed concurrently.
 */
export async function scanUntracked(
  checkout: GitRepository,
  own: readonly string[],
  entries: readonly string[],
  options: UntrackedScanOptions = {},
): Promise<UntrackedScanResult> {
  const cache = options.cache ?? null;
  const nonIgnored = options.nonIgnored ?? null;
  const canCache =
    cache !== null &&
    (cache.platform === 'linux' || cache.platform === 'darwin') &&
    nonIgnored !== null;
  const useSyncFs =
    cache === null ? process.platform !== 'win32' : cache.platform !== 'win32' && !cache.customFs;
  const lstatFile = cache?.lstatFile ?? ((path: string) => lstat(path, { bigint: true }));
  const readFileDigest = cache?.readFileDigest ?? hashFileBytes;
  const scanStartNs = canCache ? cache.clockNs() : 0n;
  const writtenFolded = options.written ? [...options.written].map(folded) : [];
  const reportsFolded = options.reports ? options.reports.map(folded) : [];
  const ignoreCheckFolders = options.ignoreCheckFolders ?? new Set<string>();
  const ignoreWalkBudget = options.ignoreWalkBudget ?? IGNORE_WALK_BUDGET;
  const stopOnIgnoreFile = options.stopOnIgnoreFile ?? false;
  const dirNodes = options.trackDirs
    ? new Map<string, { childDirs: string[]; hasOther: boolean }>()
    : null;

  const items: [string, string][] = [];
  const seenCachePaths = new Set<string>();
  let unbound = false;
  let ignoreFileFound = false;
  const skipped = (path: string) =>
    own.some((mine) => path === mine || path.startsWith(mine + '/'));
  const root = realpathSync.native(checkout.repository);

  interface IgnoreBudget {
    remaining: number;
  }
  interface DirTask {
    readonly relPath: string;
    readonly fullPath: string;
    readonly skipHash: boolean;
    readonly ignoreBudget: IgnoreBudget | null;
  }
  interface LeafTask {
    readonly relPath: string;
    readonly fullPath: string;
    readonly stat?: BigIntStats;
  }

  const dirQueue: DirTask[] = [];
  const leafWork: LeafTask[] = [];

  const hashSyncOrStream = async (fullPath: string, size: bigint): Promise<string> =>
    size <= BigInt(STREAM_HASH_THRESHOLD)
      ? sha256(readFileSync(fullPath))
      : hashFileBytes(fullPath, size);

  if (useSyncFs) {
    // On POSIX (Linux/macOS), in-thread syscalls avoid libuv's 4-thread pool overhead across
    // tens of thousands of small ignored files (e.g., node_modules/), while large (>4 MiB)
    // cold files still stream asynchronously.
    for (const entry of entries) {
      if (stopOnIgnoreFile && ignoreFileFound) break;
      const relPath = entry.replace(/\/$/u, '');
      const ignoreBudget = ignoreCheckFolders.has(entry) ? { remaining: ignoreWalkBudget } : null;
      const skipHash = skipped(relPath);
      if (skipHash && ignoreBudget === null) continue;
      const fullPath = local(checkout.repository, relPath);
      let status: BigIntStats;
      try {
        status = lstatSync(fullPath, { bigint: true });
      } catch (error) {
        if (ignoreBudget !== null) {
          ignoreFileFound = true;
          if (skipHash || stopOnIgnoreFile) continue;
        }
        throw error;
      }
      if (status.isDirectory()) {
        dirQueue.push({ relPath, fullPath, skipHash, ignoreBudget });
      } else if (!skipHash) {
        leafWork.push({ relPath, fullPath, stat: status });
      }
    }

    while (dirQueue.length > 0) {
      if (stopOnIgnoreFile && ignoreFileFound) break;
      const dir = dirQueue.pop()!;
      if (dir.skipHash && (dir.ignoreBudget === null || ignoreFileFound)) continue;
      let dirents;
      try {
        dirents = readdirSync(dir.fullPath, { withFileTypes: true });
      } catch (error) {
        if (dir.ignoreBudget !== null) {
          ignoreFileFound = true;
          if (dir.skipHash || stopOnIgnoreFile) continue;
        }
        throw error;
      }
      const node =
        dirNodes !== null && !dir.skipHash ? { childDirs: [] as string[], hasOther: false } : null;
      if (node !== null && dirNodes !== null) dirNodes.set(dir.relPath, node);
      for (const child of dirents) {
        if (dir.ignoreBudget !== null && !ignoreFileFound) {
          dir.ignoreBudget.remaining -= 1;
          if (
            dir.ignoreBudget.remaining < 0 ||
            (child.name.charCodeAt(0) === 46 && folded(child.name) === '.gitignore')
          ) {
            ignoreFileFound = true;
            if (stopOnIgnoreFile) break;
          }
        }
        const childRel = dir.relPath + '/' + child.name;
        const childFull = join(dir.fullPath, child.name);
        const childSkipHash = dir.skipHash || skipped(childRel);
        if (childSkipHash) {
          if (node !== null) node.hasOther = true;
          if (dir.ignoreBudget === null || ignoreFileFound) continue;
        }
        if (child.isDirectory()) {
          if (node !== null && !childSkipHash) node.childDirs.push(childRel);
          dirQueue.push({
            relPath: childRel,
            fullPath: childFull,
            skipHash: childSkipHash,
            ignoreBudget: dir.ignoreBudget,
          });
        } else if (child.isSymbolicLink() || child.isFile()) {
          if (node !== null) node.hasOther = true;
          if (!childSkipHash) leafWork.push({ relPath: childRel, fullPath: childFull });
        } else {
          let status: BigIntStats;
          try {
            status = lstatSync(childFull, { bigint: true });
          } catch (error) {
            if (node !== null) node.hasOther = true;
            if (dir.ignoreBudget !== null) {
              ignoreFileFound = true;
              if (childSkipHash || stopOnIgnoreFile) continue;
            }
            throw error;
          }
          if (status.isDirectory()) {
            if (node !== null && !childSkipHash) node.childDirs.push(childRel);
            dirQueue.push({
              relPath: childRel,
              fullPath: childFull,
              skipHash: childSkipHash,
              ignoreBudget: dir.ignoreBudget,
            });
          } else {
            if (node !== null) node.hasOther = true;
            if (!childSkipHash)
              leafWork.push({ relPath: childRel, fullPath: childFull, stat: status });
          }
        }
      }
    }

    if (stopOnIgnoreFile && ignoreFileFound) {
      return { digest: '', unbound: false, ignoreFileFound: true };
    }

    const processSyncLeaf = async (leaf: LeafTask): Promise<void> => {
      const status = leaf.stat ?? lstatSync(leaf.fullPath, { bigint: true });
      if (status.isSymbolicLink()) {
        cache?.entries.delete(leaf.relPath);
        items.push([leaf.relPath, 'link:' + readlinkSync(leaf.fullPath)]);
        try {
          if (!isInside(root, realpathSync.native(leaf.fullPath))) unbound = true;
        } catch {
          unbound = true;
        }
        return;
      }
      if (status.isFile()) {
        if (
          canCache &&
          !isUncacheablePath(leaf.relPath, nonIgnored, writtenFolded, reportsFolded) &&
          isCacheableStat(status, scanStartNs)
        ) {
          let devOk = cache.resolvedDevices.get(status.dev);
          if (devOk === undefined) {
            devOk = await cache.deviceSupportsStatCache(status.dev, leaf.fullPath, root);
          }
          if (devOk) {
            const prev = cache.entries.get(leaf.relPath);
            const settledAtRead =
              prev !== undefined &&
              prev.mtimeNs < prev.verifiedAtNs - RACY_WINDOW_NS &&
              prev.ctimeNs < prev.verifiedAtNs - RACY_WINDOW_NS;
            if (prev !== undefined && settledAtRead && sameStat(prev, status)) {
              items.push([leaf.relPath, prev.digest]);
              seenCachePaths.add(leaf.relPath);
              return;
            }
            const digest = await hashSyncOrStream(leaf.fullPath, status.size);
            items.push([leaf.relPath, digest]);
            cache.entries.set(leaf.relPath, {
              dev: status.dev,
              ino: status.ino,
              mode: status.mode,
              size: status.size,
              mtimeNs: status.mtimeNs,
              ctimeNs: status.ctimeNs,
              verifiedAtNs: scanStartNs,
              digest,
            });
            seenCachePaths.add(leaf.relPath);
            return;
          }
        }
        cache?.entries.delete(leaf.relPath);
        items.push([leaf.relPath, await hashSyncOrStream(leaf.fullPath, status.size)]);
        return;
      }
      if (status.isDirectory()) {
        const extraDirs: DirTask[] = [
          { relPath: leaf.relPath, fullPath: leaf.fullPath, skipHash: false, ignoreBudget: null },
        ];
        while (extraDirs.length > 0) {
          const dir = extraDirs.pop()!;
          for (const child of readdirSync(dir.fullPath, { withFileTypes: true })) {
            const childRel = dir.relPath + '/' + child.name;
            if (skipped(childRel)) continue;
            const childFull = join(dir.fullPath, child.name);
            if (child.isDirectory()) {
              extraDirs.push({
                relPath: childRel,
                fullPath: childFull,
                skipHash: false,
                ignoreBudget: null,
              });
            } else {
              await processSyncLeaf({ relPath: childRel, fullPath: childFull });
            }
          }
        }
        return;
      }
      cache?.entries.delete(leaf.relPath);
      items.push([leaf.relPath, 'special']);
    };

    for (const leaf of leafWork) await processSyncLeaf(leaf);
  } else {
    await runBounded(entries, TREE_WALK_CONCURRENCY, async (entry) => {
      const relPath = entry.replace(/\/$/u, '');
      const ignoreBudget = ignoreCheckFolders.has(entry) ? { remaining: ignoreWalkBudget } : null;
      const skipHash = skipped(relPath);
      if (skipHash && ignoreBudget === null) return;
      const fullPath = local(checkout.repository, relPath);
      let status: BigIntStats;
      try {
        status = await lstatFile(fullPath);
      } catch (error) {
        if (ignoreBudget !== null) {
          ignoreFileFound = true;
          if (skipHash || stopOnIgnoreFile) return;
        }
        throw error;
      }
      if (status.isDirectory()) {
        dirQueue.push({ relPath, fullPath, skipHash, ignoreBudget });
      } else if (!skipHash) {
        leafWork.push({ relPath, fullPath, stat: status });
      }
    });

    await drainQueue(dirQueue, TREE_WALK_CONCURRENCY, async (dir) => {
      if (stopOnIgnoreFile && ignoreFileFound) return;
      if (dir.skipHash && (dir.ignoreBudget === null || ignoreFileFound)) return;
      let dirents;
      try {
        dirents = await readdir(dir.fullPath, { withFileTypes: true });
      } catch (error) {
        if (dir.ignoreBudget !== null) {
          ignoreFileFound = true;
          if (dir.skipHash || stopOnIgnoreFile) return;
        }
        throw error;
      }
      const node =
        dirNodes !== null && !dir.skipHash ? { childDirs: [] as string[], hasOther: false } : null;
      if (node !== null && dirNodes !== null) dirNodes.set(dir.relPath, node);
      for (const child of dirents) {
        if (dir.ignoreBudget !== null && !ignoreFileFound) {
          dir.ignoreBudget.remaining -= 1;
          if (dir.ignoreBudget.remaining < 0 || folded(child.name) === '.gitignore') {
            ignoreFileFound = true;
            if (stopOnIgnoreFile) return;
          }
        }
        const childRel = dir.relPath + '/' + child.name;
        const childFull = join(dir.fullPath, child.name);
        const childSkipHash = dir.skipHash || skipped(childRel);
        if (childSkipHash) {
          if (node !== null) node.hasOther = true;
          if (dir.ignoreBudget === null || ignoreFileFound) continue;
        }
        if (child.isDirectory()) {
          if (node !== null && !childSkipHash) node.childDirs.push(childRel);
          dirQueue.push({
            relPath: childRel,
            fullPath: childFull,
            skipHash: childSkipHash,
            ignoreBudget: dir.ignoreBudget,
          });
        } else if (child.isSymbolicLink() || child.isFile()) {
          if (node !== null) node.hasOther = true;
          if (!childSkipHash) leafWork.push({ relPath: childRel, fullPath: childFull });
        } else {
          // DT_UNKNOWN or special entry: inspect with lstat without following symlinks.
          let status: BigIntStats;
          try {
            status = await lstatFile(childFull);
          } catch (error) {
            if (node !== null) node.hasOther = true;
            if (dir.ignoreBudget !== null) {
              ignoreFileFound = true;
              if (childSkipHash || stopOnIgnoreFile) continue;
            }
            throw error;
          }
          if (status.isDirectory()) {
            if (node !== null && !childSkipHash) node.childDirs.push(childRel);
            dirQueue.push({
              relPath: childRel,
              fullPath: childFull,
              skipHash: childSkipHash,
              ignoreBudget: dir.ignoreBudget,
            });
          } else {
            if (node !== null) node.hasOther = true;
            if (!childSkipHash)
              leafWork.push({ relPath: childRel, fullPath: childFull, stat: status });
          }
        }
      }
    });

    if (stopOnIgnoreFile && ignoreFileFound) {
      return { digest: '', unbound: false, ignoreFileFound: true };
    }

    const processLeaf = async (leaf: LeafTask): Promise<void> => {
      const status = leaf.stat ?? (await lstatFile(leaf.fullPath));
      if (status.isSymbolicLink()) {
        cache?.entries.delete(leaf.relPath);
        items.push([leaf.relPath, 'link:' + (await readlink(leaf.fullPath))]);
        // A link out of the checkout leads to files nothing here binds: such inputs are unbound.
        try {
          if (!isInside(root, realpathSync.native(leaf.fullPath))) unbound = true;
        } catch {
          unbound = true;
        }
        return;
      }
      if (status.isFile()) {
        if (
          canCache &&
          !isUncacheablePath(leaf.relPath, nonIgnored, writtenFolded, reportsFolded) &&
          isCacheableStat(status, scanStartNs) &&
          (await cache.deviceSupportsStatCache(status.dev, leaf.fullPath, root))
        ) {
          const prev = cache.entries.get(leaf.relPath);
          const settledAtRead =
            prev !== undefined &&
            prev.mtimeNs < prev.verifiedAtNs - RACY_WINDOW_NS &&
            prev.ctimeNs < prev.verifiedAtNs - RACY_WINDOW_NS;
          if (prev !== undefined && settledAtRead && sameStat(prev, status)) {
            items.push([leaf.relPath, prev.digest]);
            seenCachePaths.add(leaf.relPath);
            return;
          }
          const digest = await readFileDigest(leaf.fullPath, status.size);
          items.push([leaf.relPath, digest]);
          cache.entries.set(leaf.relPath, {
            dev: status.dev,
            ino: status.ino,
            mode: status.mode,
            size: status.size,
            mtimeNs: status.mtimeNs,
            ctimeNs: status.ctimeNs,
            verifiedAtNs: scanStartNs,
            digest,
          });
          seenCachePaths.add(leaf.relPath);
          return;
        }
        cache?.entries.delete(leaf.relPath);
        items.push([leaf.relPath, await readFileDigest(leaf.fullPath, status.size)]);
        return;
      }
      if (status.isDirectory()) {
        // Rare race if an entry became a directory between readdir and lstat: walk it synchronously-safe.
        const extraDirs: DirTask[] = [
          { relPath: leaf.relPath, fullPath: leaf.fullPath, skipHash: false, ignoreBudget: null },
        ];
        const extraLeaves: LeafTask[] = [];
        await drainQueue(extraDirs, TREE_WALK_CONCURRENCY, async (dir) => {
          for (const child of await readdir(dir.fullPath, { withFileTypes: true })) {
            const childRel = dir.relPath + '/' + child.name;
            if (skipped(childRel)) continue;
            const childFull = join(dir.fullPath, child.name);
            if (child.isDirectory()) {
              extraDirs.push({
                relPath: childRel,
                fullPath: childFull,
                skipHash: false,
                ignoreBudget: null,
              });
            } else {
              extraLeaves.push({ relPath: childRel, fullPath: childFull });
            }
          }
        });
        await runBounded(extraLeaves, TREE_WALK_CONCURRENCY, processLeaf);
        return;
      }
      cache?.entries.delete(leaf.relPath);
      items.push([leaf.relPath, 'special']);
    };

    await runBounded(leafWork, TREE_WALK_CONCURRENCY, processLeaf);
  }

  if (canCache) {
    // Drop entries for files that disappeared or became tracked so recycled inodes never hit.
    for (const path of cache.entries.keys()) {
      if (!seenCachePaths.has(path)) cache.entries.delete(path);
    }
  }

  items.sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0));
  return {
    digest: sha256(canonicalJson(items)),
    unbound,
    ignoreFileFound,
    ...(dirNodes !== null ? { dirNodes } : {}),
  };
}

function addBaselineDir(set: Set<string>, relPath: string): void {
  set.add(relPath);
  if (process.platform !== 'linux') set.add(folded(relPath));
}

function isBaselineDir(set: ReadonlySet<string>, relPath: string): boolean {
  return set.has(relPath) || (process.platform !== 'linux' && set.has(folded(relPath)));
}

function collectExistingDirs(checkoutRoot: string, relPath: string, into: Set<string>): void {
  const queue: { readonly rel: string; readonly full: string }[] = [
    { rel: relPath, full: local(checkoutRoot, relPath) },
  ];
  while (queue.length > 0) {
    const current = queue.pop()!;
    let status;
    try {
      status = lstatSync(current.full);
    } catch {
      continue;
    }
    if (status.isSymbolicLink() || !status.isDirectory()) continue;
    addBaselineDir(into, current.rel);
    let dirents;
    try {
      dirents = readdirSync(current.full, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of dirents) {
      if (child.isSymbolicLink() || !child.isDirectory()) continue;
      queue.push({ rel: current.rel + '/' + child.name, full: join(current.full, child.name) });
    }
  }
}

function trackedDirectorySet(tracked: readonly TrackedEntry[]): Set<string> {
  const dirs = new Set<string>();
  for (const entry of tracked) {
    if (entry.mode === '040000') dirs.add(folded(entry.path));
    const parts = entry.path.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(folded(parts.slice(0, index).join('/')));
    }
  }
  return dirs;
}

function safeRemoveEmptyDir(checkoutRoot: string, rootReal: string, relPath: string): boolean {
  const parts = relPath.split('/');
  if (
    parts.length === 0 ||
    parts.some((part) => part === '' || part === '.' || part === '..') ||
    folded(parts[0]!) === '.git'
  )
    return false;
  for (let index = 1; index <= parts.length; index += 1) {
    const current = join(checkoutRoot, ...parts.slice(0, index));
    let status;
    try {
      status = lstatSync(current);
    } catch {
      return false;
    }
    if (status.isSymbolicLink() || !status.isDirectory()) return false;
  }
  const full = join(checkoutRoot, ...parts);
  try {
    if (relative(rootReal, realpathSync.native(full)).split(sep).join('/') !== relPath)
      return false;
  } catch {
    return false;
  }
  try {
    rmdirSync(full);
    return true;
  } catch {
    return false;
  }
}

/**
 * Removes untracked folders that appeared during a run and are empty at its end (`rmdir` only,
 * deepest first, never through a symbolic link or junction, never touching tracked folders,
 * baseline folders that existed before the run, or folders that hold any entry).
 */
export function removeNewEmptyFolders(
  checkoutRoot: string,
  dirNodes: ReadonlyMap<string, ScannedDirNode>,
  baselineDirs: ReadonlySet<string>,
  trackedDirs: ReadonlySet<string>,
): string[] {
  if (dirNodes.size === 0) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync.native(checkoutRoot);
  } catch {
    return [];
  }
  const depthOf = (path: string) => path.split('/').length;
  const sorted = [...dirNodes.keys()].sort(
    (one, two) => depthOf(two) - depthOf(one) || (one < two ? -1 : one > two ? 1 : 0),
  );
  const removable = new Set<string>();
  for (const dir of sorted) {
    if (isBaselineDir(baselineDirs, dir) || trackedDirs.has(folded(dir))) continue;
    const node = dirNodes.get(dir)!;
    if (node.hasOther) continue;
    if (node.childDirs.every((child) => removable.has(child))) removable.add(dir);
  }
  const removed: string[] = [];
  for (const dir of removable) {
    if (safeRemoveEmptyDir(checkoutRoot, rootReal, dir)) removed.push(dir);
  }
  return removed;
}

async function untrackedState(
  checkout: GitRepository,
  own: readonly string[],
  entries: readonly string[],
  options?: UntrackedScanOptions,
): Promise<{ readonly digest: string; readonly unbound: boolean }> {
  const result = await scanUntracked(checkout, own, entries, options);
  return { digest: result.digest, unbound: result.unbound };
}

/** Removes stale outputs and the report, and creates the report's folder. */
function prepareOutputs(checkout: string, paths: readonly string[], report: string | null) {
  for (const path of paths)
    rmSync(local(checkout, trimmed(path)), { recursive: true, force: true });
  if (report !== null) {
    rmSync(local(checkout, report), { recursive: true, force: true });
    const parts = report.split('/');
    if (parts.length > 1)
      mkdirSync(local(checkout, parts.slice(0, -1).join('/')), { recursive: true });
  }
}

/**
 * The files below the step's outputs after the run, by path with their SHA-256, as a document. The
 * report is left out: the receipt binds its bytes by their own digest, and a report folder is
 * cleared between runs.
 */
function outputManifest(
  checkout: string,
  outputs: readonly string[],
  report: string | null,
): string {
  const files: [string, string][] = [];
  const walk = (path: string) => {
    if (path === report) return;
    let status;
    try {
      status = lstatSync(local(checkout, path));
    } catch {
      return;
    }
    if (status.isSymbolicLink()) {
      const target = readlinkSync(local(checkout, path));
      let inside = false;
      try {
        inside = isInside(
          realpathSync.native(checkout),
          realpathSync.native(local(checkout, path)),
        );
      } catch {
        inside = false;
      }
      files.push([path, (inside ? 'link:' : 'outside:') + target]);
    } else if (status.isFile()) files.push([path, sha256(readFileSync(local(checkout, path)))]);
    else if (status.isDirectory())
      for (const name of readdirSync(local(checkout, path)).sort()) walk(path + '/' + name);
  };
  for (const output of outputs) walk(trimmed(output));
  files.sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0));
  return canonicalJson({ outputs: [...outputs], files });
}

/** The report's bytes after the run: a regular file of at most 64 MiB, else no report. */
function reportBytes(checkout: string, path: string): Buffer | null {
  try {
    const file = local(checkout, path);
    const status = lstatSync(file);
    if (!status.isFile() || status.size > maximumReportBytes) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

interface Classified {
  readonly outcome: ExecutionOutcome;
  readonly exit: number | null;
  readonly failure: HelperFailureRecord | null;
  /** Why the slot API stopped the job, when it did. */
  readonly cancel: 'requested' | 'runtime_limit' | null;
  /** Captured output was complete; a stdout report needs it. */
  readonly complete: boolean;
}

// Refusals the slot API gives before it reserves a start: the job provably never started. Any
// other refusal may come once the job exists, so its end is not proven.
const beforeLaunch: ReadonlySet<string> = new Set([
  'deadline_passed',
  'cancelled',
  'cancel_requested',
  'run_active',
  'not_held',
  'not_holder',
  'invalid_request',
  'identity_unavailable',
]);

/** The outcome class of one protected run, from what the slot API returned or threw. */
function classifyRun(result: RunOutcome | unknown, thrown: boolean): Classified {
  const none = { exit: null, failure: null, cancel: null, complete: false } as const;
  if (thrown) {
    if (result instanceof SlotRefusal) {
      if (
        (result.code === 'helper_start_failed' || result.code === 'policy_blocked') &&
        result.helper
      )
        return { ...none, outcome: result.helper.outcome, failure: result.helper };
      if (beforeLaunch.has(result.code)) return { ...none, outcome: 'launch_refused' };
      return { ...none, outcome: 'end_unconfirmed', failure: result.helper };
    }
    // Anything else is not proven: the end stays unconfirmed (fail closed).
    return { ...none, outcome: 'end_unconfirmed' };
  }
  const run = result as RunOutcome;
  switch (run.outcome) {
    case 'ended':
      return {
        outcome: 'ended',
        exit: run.exitCode,
        failure: null,
        cancel: run.cancel,
        complete: run.output === 'complete',
      };
    case 'launch_failed':
    case 'crash_cleanup':
      if (run.helper !== undefined)
        return { ...none, outcome: run.helper.outcome, failure: run.helper, cancel: run.cancel };
      return {
        ...none,
        outcome: run.outcome === 'launch_failed' ? 'launch_refused' : 'ended',
        cancel: run.cancel,
      };
    case 'unconfirmed':
      return { ...none, outcome: 'end_unconfirmed', failure: run.helper ?? null };
  }
}

const blockedReasons: Readonly<
  Record<BlockReason, Exclude<RunVerdict, { verdict: 'passed' | 'failed' }>['reason']>
> = {
  runner_unqualified: 'runner_unqualified',
  capture_unproven: 'runner_unqualified',
  tool_unresolved: 'runner_unqualified',
  output_unsafe: 'runner_unqualified',
  window_required: 'window_missing',
  no_results: 'no_results',
  unmatched_case: 'no_results',
  interrupted: 'interrupted',
  slot_refused: 'interrupted',
  tree_changed: 'stale_plan',
  profile_changed: 'stale_plan',
  window_missing: 'window_missing',
  evidence_unwritable: 'interrupted',
};

function verdictOf(results: readonly ObligationResult[], released: boolean): RunVerdict {
  if (results.some((result) => result.outcome === 'failed'))
    return { verdict: 'failed', reason: 'red_evidence' };
  const blocked = results.find((result) => result.outcome === 'blocked');
  if (blocked !== undefined) return { verdict: 'blocked', reason: blockedReasons[blocked.reason] };
  // A run that stopped early, or whose hold could not be given back, is interrupted.
  if (!released || results.some((result) => result.outcome === 'not_run'))
    return { verdict: 'blocked', reason: 'interrupted' };
  // An approved omission has no receipt and cannot cover an admitted obligation.
  if (results.some((result) => result.outcome === 'known_failing'))
    return { verdict: 'blocked', reason: 'uncovered' };
  // Never green without cases: at least one passed case among the obligations (claim 18).
  const cases = results.reduce(
    (sum, result) => sum + (result.outcome === 'passed' ? (result.cases?.passed ?? 0) : 0),
    0,
  );
  return cases > 0
    ? { verdict: 'passed', reason: null }
    : { verdict: 'blocked', reason: 'no_results' };
}

/** Whether a step may be dispatched once more after red evidence (REQ-VERIFY-013). */
const mayRetry = (step: StepBody) =>
  step.class === 'test' && step.risks.length === 0 && step.criteria.length === 0;

/**
 * Executes the obligations of an admitted plan. Refuses before anything starts when the obligations
 * are not exactly the admitted steps, the environment profile is not the bound one, the checkout no
 * longer holds exactly the bound head and tree, or the journal would lie inside the checkout.
 */
export async function executePlan(input: ExecutionInput): Promise<ExecutionRun> {
  const { admission, checkout } = input;
  const { binding } = admission;
  const now = input.now ?? (() => new Date());
  if (!runPattern.test(input.run)) throw new TypeError('A run is 32 lowercase hex digits');
  if (!isAbsolute(input.journal) || !isAbsolute(checkout.repository))
    throw new TypeError('The journal folder and the checkout must be absolute');
  if (isInside(checkout.repository, input.journal) || isInside(input.journal, checkout.repository))
    return { outcome: 'refused', reason: 'journal_inside_checkout' };
  if (!matchesPlan(admission.steps, input.obligations))
    return { outcome: 'refused', reason: 'unbound_obligations' };
  if (Object.keys(input.environment).length === 0)
    return { outcome: 'refused', reason: 'profile_mismatch' };
  // Reuse and known-failing steps need the plan's records, exactly those the binding names.
  const records = input.records ?? null;
  let casePlan: CasePlan | null = null;
  if (input.reuse !== undefined || input.knownFailing !== undefined) {
    if (
      records === null ||
      recordDigest(records.basePlan) !== binding.basePlan ||
      recordDigest(records.contract) !== binding.contract
    )
      return { outcome: 'refused', reason: 'unbound_records' };
    const approval = await readApproval(records.approvals, admission.approval).catch(() => null);
    if (approval === null) return { outcome: 'refused', reason: 'unbound_records' };
    if (input.knownFailing) {
      const prepared = await prepareFailureCheck(
        input.knownFailing,
        checkout,
        admission,
        records,
        approval,
      );
      if (typeof prepared === 'string') return { outcome: 'refused', reason: prepared };
      casePlan = prepared;
    }
  }
  const context: RunContext = {
    casePlan,
    input,
    binding,
    journal: null,
    tracked: [],
    policy: null,
    now,
    sequence: 0,
    hold: null,
    written: new Set(),
    reports: input.obligations.flatMap((entry) =>
      entry.report === null ? [] : [trimmed(entry.report.path)],
    ),
    baseline: new Set(),
    baselineDirs: new Set(),
    baselineDirsCaptured: false,
    lastScanDirs: null,
    locked: [],
    releases: [],
    stop: false,
    records,
    reuseState: 'not_requested',
    index: [],
    runDispatches: [],
    fresh: [],
    ignoredCache: createIgnoredHashCache(),
  };
  // Before anything starts: the working tree exactly clean, as at admission.
  const start = await boundState(context, 'start');
  if (start !== null)
    return {
      outcome: 'refused',
      reason: start === 'profile_changed' ? 'profile_mismatch' : 'tree_changed',
    };

  context.tracked = await trackedEntries(checkout, binding.head);
  // Reuse only under a covering tier-3 grant (REQ-STACK-003) and a journal folder read exactly.
  if (casePlan === null && input.reuse !== undefined && records !== null) {
    if (!grantCovers(input.reuse.grant, records.basePlan)) context.reuseState = 'tier_unqualified';
    else {
      const index = await indexJournals(input.journal, input.run, input.store, records.approvals);
      if (index === null) context.reuseState = 'journal_unreadable';
      else {
        context.reuseState = 'granted';
        context.index = index;
      }
    }
  }
  context.journal = createJournal(input.journal, input.run);
  context.policy = input.host.policy();
  const obligations = [...input.obligations].sort(
    (one, two) =>
      order[one.step.class] - order[two.step.class] ||
      Number(one.step.needs.window) - Number(two.step.needs.window) ||
      (one.step.id < two.step.id ? -1 : 1),
  );
  const results: ObligationResult[] = [];
  let released = true;
  let removedEmptyFolders: string[] = [];
  try {
    for (const obligation of obligations) {
      if (context.stop) {
        results.push({ step: obligation.step.id, outcome: 'not_run' });
        continue;
      }
      results.push(await runObligation(context, obligation));
    }
  } finally {
    released = await releaseHold(context);
    context.journal.close();
    if (context.locked.length === 0 && context.lastScanDirs !== null) {
      removedEmptyFolders = removeNewEmptyFolders(
        checkout.repository,
        context.lastScanDirs,
        context.baselineDirs,
        trackedDirectorySet(context.tracked),
      );
      if (removedEmptyFolders.length > 0) {
        try {
          writeFileSync(
            join(dirname(context.journal.file), 'removed-empty-folders'),
            removedEmptyFolders.join('\n') + '\n',
            { flag: 'wx' },
          );
        } catch {
          // Cleanup already succeeded; a log write failure does not alter the verdict.
        }
      }
    }
  }
  return {
    outcome: 'executed',
    run: input.run,
    journal: context.journal.file,
    obligations: results,
    ...(casePlan
      ? { exactAggregate: casePlan.aggregate, ...caseDiagnostics(casePlan.comparison, results) }
      : {}),
    locked: context.locked,
    releases: context.releases,
    reuse: { state: context.reuseState, fresh: context.fresh },
    ...(removedEmptyFolders.length > 0 ? { removedEmptyFolders } : {}),
    ...verdictOf(results, released && context.releases.length === 0),
  };
}

interface RunContext {
  readonly casePlan: CasePlan | null;
  readonly input: ExecutionInput;
  readonly binding: PlanBinding;
  journal: JournalWriter | null;
  tracked: readonly TrackedEntry[];
  policy: PolicyState | null;
  readonly now: () => Date;
  sequence: number;
  hold: { readonly hold: Hold; readonly window: boolean } | null;
  /** Output and report paths of the obligations dispatched so far: the only untracked files allowed. */
  readonly written: Set<string>;
  /** The report paths of every obligation of the run. */
  readonly reports: readonly string[];
  /** Every untracked entry at the start, without ignore rules, wholly untracked folders as one. */
  baseline: ReadonlySet<string>;
  /** Untracked directories that already existed before the first command ran (never removed). */
  readonly baselineDirs: Set<string>;
  baselineDirsCaptured: boolean;
  /** Untracked directories seen at the end of the latest completed command walk. */
  lastScanDirs: ReadonlyMap<string, ScannedDirNode> | null;
  readonly locked: string[];
  readonly releases: ReleaseFailure[];
  stop: boolean;
  readonly records: ExecutionInput['records'] | null;
  reuseState: ReuseSummary['state'];
  index: readonly IndexedDispatch[];
  /** The fresh dispatches of this run so far, for the overlap rule of reuse. */
  readonly runDispatches: RunDispatch[];
  readonly fresh: { readonly step: string; readonly reason: ReuseRefusal }[];
  /** Per-run in-memory stat cache for settled ignored regular files (POSIX only). */
  readonly ignoredCache: IgnoredHashCache;
}

/**
 * One moment of the binding check, right before or right after a dispatch. One index of the bound
 * commit serves every untracked listing of the moment, each listing reading the working tree anew;
 * `entries` keeps the check's own list of every untracked entry once it was read, `nonIgnored`
 * names the untracked files Git does not ignore, and `ignoreCheckFolders` names new unignored
 * folder entries whose contents must be checked for `.gitignore` in the subsequent walk.
 */
interface Moment {
  readonly when: 'before' | 'after';
  readonly index: CommitIndex;
  entries: readonly string[] | null;
  nonIgnored: ReadonlySet<string> | null;
  ignoreCheckFolders: ReadonlySet<string>;
}

/** A moment of the check; its index is made at the first listing and removed by `index.close()`. */
function openMoment(context: RunContext, when: Moment['when']): Moment {
  return {
    when,
    index: commitIndex(context.input.checkout, context.binding.head),
    entries: null,
    nonIgnored: null,
    ignoreCheckFolders: new Set(),
  };
}

/**
 * Whether the checkout and the profile are still what the binding names: `null`, or why not. At the
 * start the working tree must be exactly clean (as at admission); before and after each dispatch it
 * must hold the bound head and tree, and its only untracked, not ignored files are the outputs and
 * reports of obligations already dispatched. Before the start and before each dispatch the
 * environment and the tools, read again, must give the bound profile digest.
 */
async function boundState(
  context: RunContext,
  at: 'start' | Moment,
): Promise<'tree_changed' | 'profile_changed' | null> {
  const { input, binding } = context;
  const checkout = input.checkout;
  const moment = at === 'start' ? at : at.when;
  if (moment !== 'after') {
    let profile: string;
    try {
      profile = environmentProfileDigest(input.environment, input.tools);
    } catch {
      return 'profile_changed';
    }
    if (profile !== binding.profile) return 'profile_changed';
  }
  if ((await resolveCommit(checkout, 'HEAD')) !== binding.head) return 'tree_changed';
  if (at === 'start') {
    if (!(await isWorkingTreeClean(checkout, binding.head))) return 'tree_changed';
    // Every untracked entry as Git lists it without any ignore rule, wholly untracked folders as one
    // entry: what a step adds beyond it is checked for ignore files of its own below.
    context.baseline = new Set(await untrackedEntries(checkout, binding.head));
    for (const entry of context.baseline) {
      if (entry.endsWith('/')) addBaselineDir(context.baselineDirs, entry.slice(0, -1));
    }
    return null;
  }
  if (!(await isTreeIntact(checkout, binding.head))) return 'tree_changed';
  const allowed = [...context.written];
  const outside = (path: string) =>
    !allowed.some((written) => path === written || path.startsWith(written + '/'));
  const files = await at.index.untrackedFiles();
  if (files.some(outside)) return 'tree_changed';
  // An ignore file the run did not start with could hide what a step wrote: only the ignore files
  // the run started with may make a new untracked file invisible to the check above. A new ignore
  // file is foreign wherever it lies, a declared output or report included, since its rules reach
  // beyond it. A new folder holding one is foreign too, unless rules from outside it, which it
  // cannot change, already ignore it whole (Git then lists neither it nor a file below it among the
  // untracked entries it does not ignore): its own ignore file hides nothing more.
  const shown = new Set(await at.index.untrackedFiles(true));
  at.entries = await at.index.untrackedEntries();
  at.nonIgnored = new Set(files);
  const checkFolders = new Set<string>();
  for (const entry of at.entries) {
    if (context.baseline.has(entry)) continue;
    if (!entry.endsWith('/')) {
      if (folded(entry.split('/').at(-1)!) === '.gitignore') return 'tree_changed';
      continue;
    }
    if (shown.has(entry) || files.some((path) => path.startsWith(entry))) checkFolders.add(entry);
  }
  at.ignoreCheckFolders = checkFolders;
  return null;
}

async function releaseHold(context: RunContext): Promise<boolean> {
  const current = context.hold;
  if (current === null) return true;
  context.hold = null;
  try {
    await current.hold.release();
    return true;
  } catch (error) {
    // A hold that cannot be released keeps its job directory; nothing else runs in it.
    context.locked.push(current.hold.acquisition);
    context.releases.push({
      acquisition: current.hold.acquisition,
      code: error instanceof SlotRefusal ? error.code : null,
      helper: error instanceof SlotRefusal ? error.helper : null,
    });
    return false;
  }
}

/** The hold for a step: the load slot, or the exclusive window for a step that needs it. */
async function holdFor(context: RunContext, step: StepBody): Promise<Hold | null> {
  const window = step.needs.window;
  if (context.hold !== null && context.hold.window === window && step.resources.length === 0)
    return context.hold.hold;
  if (!(await releaseHold(context))) return null;
  try {
    const hold = await context.input.slots.acquire(
      window ? { request: 'exclusive' } : { request: 'load' },
      {
        label: 'verify',
        resources: [...step.resources],
        ...(context.input.signal ? { signal: context.input.signal } : {}),
      },
    );
    // The hold says what it is: only the window's entry counts as the window.
    context.hold = { hold, window: hold.entry === 'window' };
    return hold;
  } catch {
    return null;
  }
}

/** An evidence store that refused a write, or answered another digest than the bytes have. */
class StoreFailure extends Error {
  constructor() {
    super('evidence_unwritable');
    this.name = 'StoreFailure';
  }
}

async function store(context: RunContext, bytes: string | Uint8Array): Promise<string> {
  const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  let digest: string;
  try {
    digest = await context.input.store.put(data);
  } catch {
    throw new StoreFailure();
  }
  if (digest !== sha256(data)) throw new StoreFailure();
  return digest;
}

async function runObligation(
  context: RunContext,
  obligation: Obligation,
): Promise<ObligationResult> {
  const { step, qualification, report } = obligation;
  const blocked = (reason: BlockReason, attempts: readonly Attempt[] = []): ObligationResult => ({
    step: step.id,
    outcome: 'blocked',
    reason,
    attempts,
  });
  // Missing qualification blocks this obligation alone; the plan stays (claim 18).
  if (qualification.outcome !== 'qualified') return blocked(qualification.reason);
  const tool =
    context.input.tools.get(step.command.tool) ?? context.input.launchers?.get(step.command.tool);
  if (tool === undefined) return blocked('tool_unresolved');
  if (step.class === 'test' && report === null) return blocked('no_results');
  // A known-failing step runs before merge only when something protects it (REQ-VERIFY-012).
  if (context.casePlan?.omit.has(step.id)) return { step: step.id, outcome: 'known_failing' };
  // Under a covering grant every decision reads the journals again: one unreadable at the start
  // names its reason for each obligation, and one completed since may serve.
  const attempts: Attempt[] = [];
  try {
    return await reuseOrDispatch(context, obligation, tool, attempts);
  } catch (error) {
    // A store that refuses a write blocks the obligation and stops the run: a dispatch whose record
    // was not stored never starts, and one whose results were not stored stays an open start.
    if (!(error instanceof StoreFailure)) throw error;
    context.stop = true;
    return blocked('evidence_unwritable', attempts);
  }
}

async function reuseOrDispatch(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
  attempts: Attempt[],
): Promise<ObligationResult> {
  const { step } = obligation;
  const blocked = (reason: BlockReason): ObligationResult => ({
    step: step.id,
    outcome: 'blocked',
    reason,
    attempts,
  });
  if (context.reuseState === 'granted' || context.reuseState === 'journal_unreadable') {
    const reused = await reuseOriginal(context, obligation, tool);
    if (reused !== null) return reused;
  }
  for (const attempt of [1, 2] as const) {
    const done = await dispatchOnce(context, obligation, tool, attempt);
    if (done.attempt !== null) attempts.push(done.attempt);
    switch (done.kind) {
      case 'passed':
        return {
          step: step.id,
          outcome: 'passed',
          attempts,
          reused: null,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'red':
        // A failing test may run once more; a risk- or criterion-bound failure blocks at once.
        if (context.casePlan === null && attempt === 1 && mayRetry(step)) continue;
        context.stop = true;
        return {
          step: step.id,
          outcome: 'failed',
          ...(done.refusal ? { reason: done.refusal } : {}),
          attempts,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'blocked':
        if (done.stop) context.stop = true;
        return blocked(done.reason);
    }
  }
  throw new Error('unreachable');
}

type Dispatched =
  | {
      readonly kind: 'passed' | 'red';
      readonly refusal?: 'unmatched_case' | null;
      readonly attempt: Attempt;
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly kind: 'blocked';
      readonly attempt: Attempt | null;
      readonly reason: BlockReason;
      /** Whether the run stops: anything but a missing usable result of this obligation alone. */
      readonly stop: boolean;
    };

// An external report is never a permitted change in the checkout. Ordinary build
// and static outputs still use the checkout and its tracked-entry checks.
function outputBinding(context: RunContext, obligation: Obligation) {
  const { step, report } = obligation;
  const { checkout, reports } = context.input;
  const external = step.class === 'test' && reports !== undefined;
  const root = external ? reports.root : checkout.repository;
  const paths = [...step.outputs, ...(report === null ? [] : [report.path])].map(trimmed);
  const args = external ? reports.bind(root, obligation) : step.command.args;
  function safe() {
    if (external) {
      try {
        const project = realpathSync.native(checkout.repository);
        if (
          realpathSync.native(root) !== root ||
          isInside(project, root) ||
          isInside(root, project)
        )
          return false;
      } catch {
        return false;
      }
    }
    return paths.every(
      (path) =>
        pathIsSafe(checkout.repository, context.tracked, path) &&
        (!external || pathIsSafe(root, [], path)),
    );
  }
  return { root, args, safe, external, writable: external ? [] : paths };
}

async function dispatchOnce(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
  attempt: 1 | 2,
): Promise<Dispatched> {
  const { input, binding } = context;
  const journal = context.journal!;
  const { step, report } = obligation;
  const checkout = input.checkout.repository;
  const { root, args, safe, external, writable } = outputBinding(context, obligation);
  // The hold first: acquiring it may wait, and nothing may pass between the checks and the start.
  const hold = await holdFor(context, step);
  if (hold === null) return { kind: 'blocked', attempt: null, reason: 'slot_refused', stop: true };
  // A measurement runs only in the exclusive window, held to its confirmed end (REQ-VERIFY-023).
  if (step.needs.window && context.hold?.window !== true)
    return { kind: 'blocked', attempt: null, reason: 'window_missing', stop: false };
  // The binding is checked once the hold is there, right before the command starts, on every attempt.
  const checkBefore = openMoment(context, 'before');
  let entriesBefore: readonly string[];
  let inputsBefore: { readonly digest: string; readonly unbound: boolean };
  if (writable.length === 0) {
    // External reports (or no outputs): prepareOutputs never touches the checkout, so the moment's
    // index can close before one unified walk checks ignore files and hashes untracked inputs.
    try {
      const before = await boundState(context, checkBefore);
      if (before !== null) return { kind: 'blocked', attempt: null, reason: before, stop: true };
      entriesBefore = checkBefore.entries!;
    } finally {
      await checkBefore.index.close();
    }
    const scanBefore = await scanUntracked(context.input.checkout, writable, entriesBefore, {
      cache: context.ignoredCache,
      nonIgnored: checkBefore.nonIgnored,
      written: context.written,
      reports: context.reports,
      ignoreCheckFolders: checkBefore.ignoreCheckFolders,
      stopOnIgnoreFile: true,
      trackDirs: !context.baselineDirsCaptured,
    });
    if (scanBefore.ignoreFileFound)
      return { kind: 'blocked', attempt: null, reason: 'tree_changed', stop: true };
    if (!context.baselineDirsCaptured && scanBefore.dirNodes !== undefined) {
      for (const dir of scanBefore.dirNodes.keys()) addBaselineDir(context.baselineDirs, dir);
      context.baselineDirsCaptured = true;
    }
    if (!args || !safe())
      return { kind: 'blocked', attempt: null, reason: 'output_unsafe', stop: attempt > 1 };
    prepareOutputs(root, step.outputs, report?.path ?? null);
    inputsBefore = { digest: scanBefore.digest, unbound: scanBefore.unbound };
  } else {
    try {
      const before = await boundState(context, checkBefore);
      if (before !== null) return { kind: 'blocked', attempt: null, reason: before, stop: true };
      // Check any new unignored folder for `.gitignore` before prepareOutputs can remove stale outputs.
      for (const folder of checkBefore.ignoreCheckFolders) {
        if (await holdsIgnoreFileFolder(checkout, folder))
          return { kind: 'blocked', attempt: null, reason: 'tree_changed', stop: true };
      }
      // Every path the step may write is checked right before anything is removed, on every attempt:
      // an earlier attempt may have left a link on the way.
      if (!args || !safe())
        return { kind: 'blocked', attempt: null, reason: 'output_unsafe', stop: attempt > 1 };
      if (!context.baselineDirsCaptured) {
        for (const entry of context.baseline) {
          if (!entry.endsWith('/')) continue;
          const base = entry.slice(0, -1);
          if (
            writable.some(
              (path) => path === base || path.startsWith(base + '/') || base.startsWith(path + '/'),
            )
          ) {
            collectExistingDirs(checkout, base, context.baselineDirs);
          }
        }
      }
      prepareOutputs(root, step.outputs, report?.path ?? null);
      for (const path of writable) context.written.add(path);
      // Stale outputs were removed after the check listed the untracked entries: listed again.
      entriesBefore = await checkBefore.index.untrackedEntries();
    } finally {
      await checkBefore.index.close();
    }
    // The files are read once the moment's index is gone: the temporary folder may lie in the checkout.
    const scanBefore = await scanUntracked(context.input.checkout, writable, entriesBefore, {
      cache: context.ignoredCache,
      nonIgnored: checkBefore.nonIgnored,
      written: context.written,
      reports: context.reports,
      trackDirs: !context.baselineDirsCaptured,
    });
    if (!context.baselineDirsCaptured && scanBefore.dirNodes !== undefined) {
      for (const dir of scanBefore.dirNodes.keys()) addBaselineDir(context.baselineDirs, dir);
      context.baselineDirsCaptured = true;
    }
    inputsBefore = { digest: scanBefore.digest, unbound: scanBefore.unbound };
  }
  const series = commandSeries(input);

  const environment = { ...hold.environment, ...input.environment };
  const dispatch: Dispatch = {
    schemaVersion: 1,
    kind: 'dispatch',
    run: input.run,
    sequence: ++context.sequence,
    step: step.id,
    attempt,
    binding,
    approval: input.admission.approval,
    effective: {
      inputs: inputsDigest(binding.tree, step, context.tracked, inputsBefore.digest, series),
      environment: sha256(canonicalJson(sortedEntries(environment))),
      tool: toolDigest(tool),
    },
    acquisition: hold.acquisition,
    startedAt: context.now().toISOString(),
  };
  const dispatchDigest = recordDigest(checkedRecord(dispatch, 'dispatch'));
  await store(context, canonicalJson(dispatch));
  // Journalled at start: on disk, whole, before the command can run (REQ-VERIFY-007).
  journal.append({ entry: 'start', sequence: dispatch.sequence, dispatch: dispatchDigest });

  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let overflow = false;
  let result: unknown;
  let thrown = false;
  try {
    result = await hold.run(
      {
        executable: tool.executable,
        cwd: local(checkout, step.command.cwd),
        args: [...tool.args, ...args],
        env: input.environment,
        // Exactly the bound environment: nothing of the verifier's own environment reaches the job.
        inherit: false,
      },
      {
        output(channel, bytes) {
          if (channel !== 'stdout' || report?.stdout !== true) return;
          stdoutBytes += bytes.length;
          if (stdoutBytes <= maximumReportBytes) stdout.push(bytes);
          else overflow = true;
        },
      },
    );
  } catch (error) {
    result = error;
    thrown = true;
  }
  const stopped = classifyRun(result, thrown);
  // The slot API stops a job at the hold's runtime limit; when that stop is read without its reason
  // recorded (a failed cancellation write, the job's own time limit firing first), an end at or after
  // the deadline is still a stop, never a recorded completion.
  const classified =
    stopped.outcome === 'ended' && stopped.cancel === null && Date.now() >= hold.deadline
      ? { ...stopped, cancel: 'runtime_limit' as const }
      : stopped;
  const started = Date.parse(dispatch.startedAt);
  const ran = (passed: boolean) => context.runDispatches.push({ step, started, passed });
  const ended = classified.outcome === 'ended';
  if (classified.outcome === 'end_unconfirmed') {
    // The job may still run: its hold and job directory stay; nothing more runs in this run.
    context.locked.push(hold.acquisition);
    context.hold = null;
  }
  const checkAfter = openMoment(context, 'after');
  let tree: ExecutionRecordV2['tree'];
  let entriesAfter: readonly string[] | null;
  try {
    tree = ended
      ? (await boundState(context, checkAfter)) === null
        ? 'intact'
        : 'changed'
      : 'unknown';
    // Nothing is written between the check's list of the untracked entries and the inputs below,
    // so the check's own list serves.
    entriesAfter = ended
      ? (checkAfter.entries ?? (await checkAfter.index.untrackedEntries()))
      : null;
  } finally {
    await checkAfter.index.close();
  }
  // The inputs right after the command, beside those right before it: an original whose inputs
  // moved while it ran is never taken over. The files are read once the moment's index is gone,
  // with any new unignored folder's ignore-file check folded into the same walk.
  const afterScan =
    entriesAfter === null
      ? null
      : await scanUntracked(context.input.checkout, writable, entriesAfter, {
          cache: context.ignoredCache,
          nonIgnored: tree === 'intact' ? checkAfter.nonIgnored : null,
          written: context.written,
          reports: context.reports,
          ignoreCheckFolders: tree === 'intact' ? checkAfter.ignoreCheckFolders : undefined,
          trackDirs: true,
        });
  if (afterScan?.dirNodes !== undefined) context.lastScanDirs = afterScan.dirNodes;
  if (tree === 'intact' && afterScan?.ignoreFileFound) tree = 'changed';
  const after =
    afterScan === null ? null : { digest: afterScan.digest, unbound: afterScan.unbound };
  const execution: ExecutionRecordV2 = {
    schemaVersion: 2,
    inputs:
      after === null || (series && (inputsBefore.unbound || after.unbound))
        ? null
        : {
            before: dispatch.effective.inputs,
            after: inputsDigest(binding.tree, step, context.tracked, after.digest, series),
          },
    kind: 'verify-execution',
    dispatch: dispatchDigest,
    outcome: classified.outcome,
    exit: classified.exit,
    failure: classified.failure,
    jobDirectory: classified.outcome === 'end_unconfirmed' ? 'locked' : 'free',
    cancel: classified.cancel,
    tree,
    environment: {
      platform: input.host.platform,
      arch: input.host.arch,
      host: input.host.host,
      helper: input.host.helper(hold.acquisition),
      policy: context.policy,
    },
    endedAt: context.now().toISOString(),
  };
  const executionDigest = await store(context, executionRecordText(execution));
  const attemptOf = (record: string | null): Attempt => ({
    attempt,
    sequence: dispatch.sequence,
    dispatch: dispatchDigest,
    execution: executionDigest,
    record,
    outcome: classified.outcome,
  });
  // No recorded completion: no receipt, never green, never retried (REQ-VERIFY-007, -013). A job
  // the slot API stopped (its runtime limit or a requested cancellation) is one, whatever its exit.
  if (!ended || classified.exit === null || classified.cancel !== null) {
    journal.append({
      entry: 'interrupted',
      sequence: dispatch.sequence,
      dispatch: dispatchDigest,
      execution: executionDigest,
    });
    ran(false);
    return { kind: 'blocked', attempt: attemptOf(null), reason: 'interrupted', stop: true };
  }
  const exit = classified.exit;

  // The report: the step's own file, or its captured stdout saved at the report path, written only
  // while the path is still safe.
  let reportData: Buffer | null = null;
  const readable = !external || safe();
  if (report !== null && readable) {
    if (report.stdout) {
      if (
        classified.complete &&
        !overflow &&
        (external || pathIsSafe(root, context.tracked, report.path))
      ) {
        try {
          writeFileSync(local(root, report.path), Buffer.concat(stdout), { flag: 'wx' });
          reportData = reportBytes(root, report.path);
        } catch {
          reportData = null;
        }
      }
    } else reportData = reportBytes(root, report.path);
  }
  const reportDigest = reportData === null ? null : await store(context, reportData);
  let evidence: RunnerEvidence | null = null;
  if (step.class === 'test' && report !== null && reportDigest !== null) {
    const answer = await input.adapter.evidence(
      step,
      report.path,
      exit,
      context.casePlan ? reportDigest : undefined,
    );
    if (answer.outcome === 'answered' && answer.output.step === step.id) {
      const { step: _step, ...rest } = answer.output;
      evidence = rest;
    }
  }
  const refusal = caseReportRefusal(context.casePlan?.comparison, step, reportDigest, evidence);
  if (refusal) evidence = null;
  const cases = step.class === 'test' ? (evidence?.cases ?? null) : null;
  const outputs =
    step.outputs.length === 0 || (external && !safe())
      ? null
      : await store(context, outputManifest(root, step.outputs, report?.path ?? null));
  const usable =
    step.class !== 'test' ||
    (cases !== null &&
      cases.passed > 0 &&
      // An image obligation needs its own capture evidence; image evidence covers only it.
      (!step.needs.capture || (evidence!.fingerprint !== null && evidence!.images.length > 0)));
  const passed = exit === 0 && (cases === null || cases.failed === 0) && usable;
  const record: StepRecord = {
    schemaVersion: 1,
    kind: 'step-record',
    run: input.run,
    step: step.id,
    class: step.class,
    attempt,
    outcome: passed ? 'passed' : 'failed',
    origin: 'fresh',
    receipt: {
      dispatch: dispatchDigest,
      endedAt: execution.endedAt,
      exit,
      report: reportDigest,
      cases,
      outputs,
    },
    original: null,
  };
  const recordText = canonicalJson(checkedRecord(record, 'step-record'));
  const recordDigestValue = await store(context, recordText);
  journal.append({
    entry: 'end',
    sequence: dispatch.sequence,
    dispatch: dispatchDigest,
    record: recordDigestValue,
    execution: executionDigest,
  });
  const done = attemptOf(recordDigestValue);
  ran(passed && tree === 'intact');
  // A command that changed the bound tree leaves nothing to trust after it.
  if (tree !== 'intact')
    return { kind: 'blocked', attempt: done, reason: 'tree_changed', stop: true };
  if (refusal && exit === 0) return { kind: 'blocked', attempt: done, reason: refusal, stop: true };
  if (passed) return { kind: 'passed', attempt: done, cases, evidence };
  // Red evidence: the command failed or its report names failed cases.
  if (exit !== 0 || (cases !== null && cases.failed > 0))
    return { kind: 'red', attempt: done, cases, evidence, refusal };
  return { kind: 'blocked', attempt: done, reason: 'no_results', stop: false };
}

/**
 * The digest of a step's effective inputs (REQ-VERIFY-007): the bound tree's object ID (a step may
 * read any tracked file, shared configuration, lock files and the runner's configuration included,
 * whatever its declared scope, so the scope never narrows what is bound), the step's input scope with
 * every tracked file and link within it by path, mode and object, and the state of every untracked
 * file (`untrackedState`). The run starts only on a
 * clean checkout, so every untracked file a step can read was written during the run (by an earlier
 * step) or is ignored; both are in the untracked state. The environment and the tool are bound by
 * their own digests.
 */
function inputsDigest(
  tree: string,
  step: StepBody,
  tracked: readonly TrackedEntry[],
  ignored: string,
  series = false,
): string {
  const entries = tracked
    .filter((entry) => entry.mode !== '040000' && scopeCovers(step.inputs, entry.path))
    .map((entry) => [entry.path, entry.mode, entry.object]);
  const text = canonicalJson({ tree, inputs: step.inputs, entries, ignored });
  // Older runs did not withhold the pair for an unbound intermediate link.
  return sha256(series ? 'command-series-v1\n' + text : text);
}

/**
 * Takes over an original result for the obligation when one may stand for it now (claim 3): the
 * bound state is checked first, a step with resources never reuses (its data comes from a lease),
 * and the reused step record names the original. `null` when the obligation must run fresh; the
 * reason is kept in the run's reuse summary.
 */
async function reuseOriginal(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
): Promise<ObligationResult | null> {
  const { input, binding } = context;
  const { step, report } = obligation;
  const fresh = (reason: ReuseRefusal) => {
    context.fresh.push({ step: step.id, reason });
    return null;
  };
  if (step.resources.length > 0) return fresh('inputs_changed');
  const { root, args, safe, external, writable } = outputBinding(context, obligation);
  if (!args || (external && !safe())) return fresh('outputs_changed');
  const check = openMoment(context, 'before');
  let bound: 'tree_changed' | 'profile_changed' | null;
  let entries: readonly string[];
  try {
    bound = await boundState(context, check);
    entries = check.entries ?? [];
  } finally {
    await check.index.close();
  }
  if (bound !== null) return null;
  // The files are read once the moment's index is gone, folding the ignore-file check into the walk.
  const state = await scanUntracked(context.input.checkout, writable, entries, {
    cache: context.ignoredCache,
    nonIgnored: check.nonIgnored,
    written: context.written,
    reports: context.reports,
    ignoreCheckFolders: check.ignoreCheckFolders,
    stopOnIgnoreFile: true,
    trackDirs: !context.baselineDirsCaptured,
  });
  if (state.ignoreFileFound) return null;
  if (!context.baselineDirsCaptured && state.dirNodes !== undefined) {
    for (const dir of state.dirNodes.keys()) addBaselineDir(context.baselineDirs, dir);
    context.baselineDirsCaptured = true;
  }
  // The journal folder is read again for every decision: another run may have added to it.
  const index = await indexJournals(
    input.journal,
    input.run,
    input.store,
    context.records!.approvals,
  );
  if (index === null) return fresh('journal_unreadable');
  if (state.unbound) return fresh('inputs_unbound');
  const outputs =
    step.outputs.length === 0 ? null : outputManifest(root, step.outputs, report?.path ?? null);
  if (outputs !== null && outputs.includes('"outside:')) return fresh('outputs_changed');
  const resume = input.reuse?.resume ?? null;
  const resumed =
    resume === null
      ? new Set<string>()
      : await resumedOriginals(input.journal, resume, index, input.store);
  const choice = await chooseOriginal({
    step,
    index,
    runDispatches: context.runDispatches,
    resume,
    resumeContract: context.records!.contract,
    resumed,
    current: {
      binding,
      adapter: {
        name: context.records!.basePlan.adapter.name,
        version: context.records!.basePlan.adapter.version,
      },
      effective: {
        inputs: inputsDigest(
          binding.tree,
          step,
          context.tracked,
          state.digest,
          commandSeries(input),
        ),
        environment: sha256(canonicalJson(sortedEntries(input.environment))),
        tool: toolDigest(tool),
      },
      host: input.host.host,
      platform: input.host.platform,
      arch: input.host.arch,
      outputs,
    },
    store: input.store,
    checkout: input.checkout,
  });
  if (choice.outcome === 'refused') return fresh(choice.reason);
  const original = choice.original;
  // The original's report goes back on disk from the store, where later steps may read it: what
  // they find there is what the original left. An original whose report was not stored (none
  // written, or one too large to keep) cannot put it back and is not taken over.
  if (report !== null) {
    const path = trimmed(report.path);
    const digest = original.terminal.record.receipt!.report;
    if (digest === null) return fresh('incomplete_receipt');
    const bytes = await readEvidence(input.store, digest);
    if (bytes === null || !safe()) return fresh('outputs_changed');
    prepareOutputs(root, [], path);
    writeFileSync(local(root, path), bytes, { flag: 'wx' });
  }
  const record: StepRecord = {
    schemaVersion: 1,
    kind: 'step-record',
    run: input.run,
    step: step.id,
    class: step.class,
    attempt: 1,
    outcome: 'passed',
    origin: 'reused',
    receipt: null,
    original: {
      record: original.terminal.recordDigest,
      run: original.run,
      head: original.dispatch.binding.head,
      tree: original.dispatch.binding.tree,
      base: original.dispatch.binding.base,
    },
  };
  const digest = await store(context, canonicalJson(checkedRecord(record, 'step-record')));
  // The run's reuse list: what it took over, for a later resume of this run.
  appendReuseList(input.journal, input.run, {
    dispatch: original.digest,
    record: digest,
    step: step.id,
  });
  // The original's outputs stay as they are; later checks allow them like dispatched ones.
  for (const path of writable) context.written.add(path);
  return {
    step: step.id,
    outcome: 'passed',
    attempts: [],
    reused: { record: digest, original: original.terminal.recordDigest, run: original.run },
    cases: original.terminal.record.receipt!.cases,
    evidence: null,
  };
}

function matchesPlan(steps: readonly StepBody[], obligations: readonly Obligation[]) {
  // The obligations are exactly the admitted steps, each once and unchanged.
  const admitted = new Map(steps.map((step) => [step.id, canonicalJson(step)]));
  const seen = new Set<string>();
  for (const obligation of obligations) {
    if (
      admitted.get(obligation.step.id) !== canonicalJson(obligation.step) ||
      seen.has(obligation.step.id)
    )
      return false;
    seen.add(obligation.step.id);
  }
  if (seen.size !== admitted.size) return false;
  return true;
}

/**
 * Whether every command the original's run started for its step left exactly `inputs`, a failed
 * attempt before a retry included. Only the run's first dispatch may have moved them, as a runner
 * that rewrites its ignored cache does. A later one that did started from another state than the
 * command before it left, so something outside the run changed in between.
 */
function leftInputs(index: readonly IndexedDispatch[], original: IndexedDispatch, inputs: string) {
  return index
    .filter((o) => o.run === original.run && o.dispatch.step === original.dispatch.step)
    .every(({ dispatch: { effective, sequence }, terminal }) => {
      if (terminal?.entry !== 'end' || terminal.execution.schemaVersion !== 2) return false;
      const recorded = terminal.execution.inputs;
      return (
        recorded?.before === effective.inputs &&
        recorded.after === inputs &&
        (sequence === 1 || effective.inputs === inputs)
      );
    });
}

// Only these steps take comparable snapshots. Every command sees the whole checkout
// and its own report lives outside it, so no command-specific paths are subtracted.
function commandSeries(input: Pick<ExecutionInput, 'reports' | 'obligations'>): boolean {
  return (
    input.reports !== undefined &&
    input.obligations.length > 1 &&
    input.obligations.every(
      ({ step }) =>
        step.class === 'test' && step.runner === 'command' && step.inputs === 'repository',
    )
  );
}

// The journal numbers dispatches in execution order. Check every handoff, not just
// the final bytes: a command might restore a file that changed before it started.
function continuousInputs(
  index: readonly IndexedDispatch[],
  originals: readonly IndexedDispatch[],
  current: string,
) {
  const run = originals[0]!.run;
  const attempts = index.filter((entry) => entry.run === run);
  if (attempts.length !== originals.length) return false;
  let previous: string | undefined;
  for (const entry of attempts) {
    const { dispatch, terminal } = entry;
    if (
      !originals.includes(entry) ||
      dispatch.attempt !== 1 ||
      terminal?.entry !== 'end' ||
      terminal.execution.schemaVersion !== 2
    )
      return false;
    const pair = terminal.execution.inputs;
    if (
      pair?.before !== dispatch.effective.inputs ||
      (previous !== undefined && previous !== pair.before)
    )
      return false;
    previous = pair.after;
  }
  return previous === current;
}

/** Check the original dispatches for a whole local run without importing or running a step. */
export async function currentReceipts(
  input: Pick<
    ExecutionInput,
    | 'store'
    | 'tools'
    | 'launchers'
    | 'host'
    | 'environment'
    | 'checkout'
    | 'journal'
    | 'reports'
    | 'obligations'
  >,
  admission: AdmittedPlan,
  originals: readonly { step: string; record: string }[],
  index: readonly IndexedDispatch[],
) {
  const { checkout, store, host } = input;
  const { binding, steps } = admission;
  if (
    isInside(checkout.repository, input.journal) ||
    isInside(input.journal, checkout.repository) ||
    Object.keys(input.environment).length === 0 ||
    !matchesPlan(steps, input.obligations) ||
    environmentProfileDigest(input.environment, input.tools) !== binding.profile ||
    !(await isWorkingTreeClean(checkout, binding.head))
  )
    return false;
  const tracked = await trackedEntries(checkout, binding.head);
  const entries = await untrackedEntries(checkout, binding.head);
  const environment = sha256(canonicalJson(sortedEntries(input.environment)));
  const policy = canonicalJson(host.policy());
  const series = commandSeries(input);
  const commands: IndexedDispatch[] = [];
  for (const { step, report, qualification } of input.obligations) {
    if (qualification.outcome !== 'qualified' || (step.class === 'test' && report === null))
      return false;
    const digest = originals.find((o) => o.step === step.id)?.record;
    const original = index.find(
      (o) => o.terminal?.entry === 'end' && o.terminal.recordDigest === digest,
    );
    const tool = input.tools.get(step.command.tool) ?? input.launchers?.get(step.command.tool);
    if (
      !tool ||
      step.resources.length ||
      !original ||
      canonicalJson(original.step) !== canonicalJson(step) ||
      original.terminal?.entry !== 'end' ||
      !(await recordedCompletion(original, step, store))
    )
      return false;
    const { execution, record } = original.terminal;
    const source = execution.environment;
    if (
      source.host !== host.host ||
      source.platform !== host.platform ||
      source.arch !== host.arch ||
      canonicalJson(source.policy) !== policy
    )
      return false;
    const external = step.class === 'test' && input.reports !== undefined;
    const paths = external ? [] : [...step.outputs, ...(report ? [report.path] : [])].map(trimmed);
    if (paths.some((path) => !pathIsSafe(checkout.repository, tracked, path))) return false;
    const { effective } = original.dispatch;
    if (effective.tool !== toolDigest(tool) || effective.environment !== environment) return false;
    if (series) commands.push(original);
    else {
      const state = await untrackedState(checkout, paths, entries);
      if (
        state.unbound ||
        !leftInputs(index, original, inputsDigest(binding.tree, step, tracked, state.digest))
      )
        return false;
    }
    // The private report folder is new and empty in every command. What a test step wrote there
    // counts by its stored records alone, which the recorded completion requires.
    if (step.outputs.length && !external) {
      const outputs = outputManifest(checkout.repository, step.outputs, report?.path ?? null);
      if (outputs.includes('"outside:') || sha256(outputs) !== record.receipt?.outputs)
        return false;
    }
    if (newerFailure(original, step, index)) return false;
  }
  if (series) {
    const state = await untrackedState(checkout, [], entries);
    if (state.unbound) return false;
    return continuousInputs(
      index,
      commands,
      inputsDigest(binding.tree, steps[0]!, tracked, state.digest, true),
    );
  }
  return true;
}
