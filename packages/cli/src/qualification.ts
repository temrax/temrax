import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, sep } from 'node:path';
import {
  routerReadDefaults,
  type EffectiveConfig,
  type ReadConfinement,
} from '@temrax/core/config';
import { codexBuilderDigest, PathResolutionStopped, withinPathControls } from '@temrax/router';
import type {
  ModelProfile,
  PathControls,
  ProcessOutcome,
  ProfileProbe,
  ProviderAdapter,
} from '@temrax/router';
import { decodeJsonText, readSchemaVersion } from '@temrax/schema/json-text';
import {
  CODEX_CLIENT,
  PROBE_CRITERIA_VERSION,
  probePrompt,
  profileProbe,
  selectedAdapter,
} from './probe.ts';
import type { ProbeEntry, ProbeInput } from './probe.ts';

// What a remembered qualification of the `strict` read confinement is bound to: the client and how
// it is launched, its sandbox backend, its version, the digest of every file of its installation
// (natively the installation root of the client's resolved executable, with the resources beside its
// `bin` folder; in WSL the client's package with its vendored binaries, and the system's
// bubblewrap), the model and effort asked, and the digest of how Temrax builds the profile,
// audits the trace, words the probe and judges it. A change of any part is another key.
// Not covered: the operating system's own isolation (the Windows process isolation, the Linux
// kernel) and libraries outside the installation; the maximum age bounds how long a pass outlives
// a change there.
export interface QualificationParts {
  readonly client: 'codex-cli';
  readonly launcher: 'native' | 'wsl';
  readonly distribution: string | null;
  readonly backend: 'mxc' | 'linux' | 'seatbelt';
  readonly version: string;
  readonly installationSha256: string;
  readonly model: string;
  readonly effort: string;
  readonly builder: string;
}

const PART_NAMES = [
  'client',
  'launcher',
  'distribution',
  'backend',
  'version',
  'installationSha256',
  'model',
  'effort',
  'builder',
] as const;

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const DIGEST = /^[0-9a-f]{64}$/u;
const DISTRIBUTION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const VERSION = /^codex-cli [0-9A-Za-z.+-]{1,48}$/u;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,127}$/u;
const EFFORT = /^[a-z]{1,16}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const RECORD_FILE = /^codex-([0-9a-f]{64})\.json$/u;
const RECORD_LIMIT = 16 * 1024;
const DAY_MS = 86_400_000;
const KIND = 'codex-qualification';

/** The key of a set of parts: the digest of the parts in their fixed order. */
export function qualificationKey(parts: QualificationParts): string {
  return sha256(JSON.stringify(PART_NAMES.map((name) => parts[name])));
}

// What Temrax adds to a qualification: the digest of the argument builder (with the audit version),
// the probe prompt and the version of the probe's pass criteria.
export interface BuilderInputs {
  readonly codex: string;
  readonly prompt: string;
  readonly criteria: number;
}

export function builderDigest(inputs: BuilderInputs): string {
  return sha256(JSON.stringify([inputs.codex, inputs.prompt, inputs.criteria]));
}

export function qualificationBuilder(imageCheck = false): string {
  return builderDigest({
    codex: codexBuilderDigest(imageCheck),
    prompt: probePrompt(
      { denied: '<denied>', outside: '<outside>', temp: '<temp>' },
      CODEX_CLIENT,
      imageCheck,
    ),
    criteria: PROBE_CRITERIA_VERSION,
  });
}

export interface QualificationRecord {
  readonly schemaVersion: 1;
  readonly kind: typeof KIND;
  readonly key: string;
  readonly parts: QualificationParts;
  readonly qualifiedAt: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactly = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function isParts(value: unknown): value is QualificationParts {
  if (!isRecord(value) || !hasExactly(value, PART_NAMES)) return false;
  const native = value.launcher === 'native';
  return (
    value.client === 'codex-cli' &&
    (native || value.launcher === 'wsl') &&
    (native
      ? value.distribution === null
      : typeof value.distribution === 'string' && DISTRIBUTION.test(value.distribution)) &&
    (value.backend === 'mxc' || value.backend === 'linux' || value.backend === 'seatbelt') &&
    typeof value.version === 'string' &&
    VERSION.test(value.version) &&
    typeof value.installationSha256 === 'string' &&
    DIGEST.test(value.installationSha256) &&
    typeof value.model === 'string' &&
    MODEL.test(value.model) &&
    typeof value.effort === 'string' &&
    EFFORT.test(value.effort) &&
    typeof value.builder === 'string' &&
    DIGEST.test(value.builder)
  );
}

// A record read exactly: JSON with no duplicate key or secret shape, the exact version token, the
// closed shape above, a key equal to the digest of its parts, and a time written as Temrax writes
// it. Anything else is none.
export function parseQualification(text: string): QualificationRecord | null {
  const refuse = () => new Error('refused');
  try {
    readSchemaVersion(decodeJsonText(text, RECORD_LIMIT, refuse), [1], refuse);
  } catch {
    return null;
  }
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !hasExactly(value, ['schemaVersion', 'kind', 'key', 'parts', 'qualifiedAt'])
  )
    return null;
  if (value.kind !== KIND || !isParts(value.parts)) return null;
  if (typeof value.key !== 'string' || value.key !== qualificationKey(value.parts)) return null;
  if (typeof value.qualifiedAt !== 'string' || !INSTANT.test(value.qualifiedAt)) return null;
  const at = Date.parse(value.qualifiedAt);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value.qualifiedAt) return null;
  return { ...(value as unknown as QualificationRecord), schemaVersion: 1 };
}

export type StoredQualification =
  | { readonly state: 'valid' | 'expired'; readonly record: QualificationRecord }
  | { readonly state: 'missing' | 'refused' };

const recordFile = (folder: string, key: string) => join(folder, `codex-${key}.json`);

// The remembered qualification of one key, judged at `now`: valid while younger than the maximum
// age, expired after it; a record that does not read exactly, names another key or a later time
// than `now` is refused and counts as none.
export async function readQualification(
  folder: string,
  key: string,
  now: number,
  maxAgeDays: number,
): Promise<StoredQualification> {
  if (!DIGEST.test(key)) return { state: 'refused' };
  let text: string;
  try {
    text = await readFile(recordFile(folder, key), 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'missing' }
      : { state: 'refused' };
  }
  const record = parseQualification(text);
  if (record === null || record.key !== key) return { state: 'refused' };
  const age = now - Date.parse(record.qualifiedAt);
  if (age < 0) return { state: 'refused' };
  return { state: age <= maxAgeDays * DAY_MS ? 'valid' : 'expired', record };
}

/** Remembers a passed qualification: a new file under a temporary name, then renamed into place. */
export async function writeQualification(
  folder: string,
  parts: QualificationParts,
  now: number,
): Promise<string> {
  if (!isParts(parts)) throw new TypeError('qualification: parts outside their form');
  await mkdir(folder, { recursive: true });
  const key = qualificationKey(parts);
  const record: QualificationRecord = {
    schemaVersion: 1,
    kind: KIND,
    key,
    parts,
    qualifiedAt: new Date(now).toISOString(),
  };
  const temporary = join(folder, `.codex-${key}.${randomBytes(6).toString('hex')}.tmp`);
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  try {
    await rename(temporary, recordFile(folder, key));
  } finally {
    await rm(temporary, { force: true });
  }
  return key;
}

/** Forgets the remembered pass of a key, after a probe for that key failed. */
export async function forgetQualification(folder: string, key: string): Promise<void> {
  if (DIGEST.test(key)) await rm(recordFile(folder, key), { force: true });
}

export interface QualificationListing {
  readonly key: string;
  readonly state: 'valid' | 'expired' | 'obsolete' | 'refused';
  readonly parts: QualificationParts | null;
  readonly qualifiedAt: string | null;
}

/** Every remembered qualification of the folder, judged at `now`, in key order. */
export async function listQualifications(
  folder: string,
  now: number,
  maxAgeDays: number,
  builder?: string,
): Promise<QualificationListing[]> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const keys = names
    .map((name) => RECORD_FILE.exec(name)?.[1])
    .filter((key): key is string => key !== undefined)
    .sort();
  const listings: QualificationListing[] = [];
  for (const key of keys) {
    const stored = await readQualification(folder, key, now, maxAgeDays);
    listings.push(
      'record' in stored
        ? {
            key,
            state:
              builder !== undefined && stored.record.parts.builder !== builder
                ? 'obsolete'
                : stored.state,
            parts: stored.record.parts,
            qualifiedAt: stored.record.qualifiedAt,
          }
        : { key, state: 'refused', parts: null, qualifiedAt: null },
    );
  }
  return listings;
}

export interface PassedCheck {
  /** Days since then. */
  readonly age: number;
  /** What the client said of its version then, such as `codex-cli 1.2.3`. */
  readonly version: string;
}

/**
 * When each model at its effort last passed the check on this computer, as `model:effort`. Only passes
 * of the check as this version of Temrax makes it count. A job also compares the client and its
 * version, so it can check once more all the same. Only a start of the client tells its version.
 */
export async function passedChecks(
  folder: string,
  now: number,
): Promise<Readonly<Record<string, PassedCheck>>> {
  const builder = qualificationBuilder();
  const passed: Record<string, PassedCheck> = {};
  for (const { state, parts, qualifiedAt } of await listQualifications(
    folder,
    now,
    Infinity,
    builder,
  )) {
    if (state !== 'valid' || parts === null) continue;
    const unit = `${parts.model}:${parts.effort}`;
    const age = (now - Date.parse(qualifiedAt!)) / DAY_MS;
    if (age < (passed[unit]?.age ?? Infinity)) passed[unit] = { age, version: parts.version };
  }
  return passed;
}

/** For how many days a pass counts in this project. */
export const checkDays = ({ router }: Pick<EffectiveConfig, 'router'>): number =>
  router.qualificationMaxAgeDays ?? routerReadDefaults.qualificationMaxAgeDays;

// The digest of an installation: each regular file below its root as its path relative to the
// root (`/`-separated) and its SHA-256, in path order.
function installationDigest(files: readonly (readonly [string, string])[]): string {
  return sha256(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

// The file's digest; the signal stops the reading between chunks.
export const fileDigest = (path: string, signal?: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path, { signal })
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });

/**
 * The digest of every regular file below a host folder, or null when the folder holds a link or
 * anything else that is neither a folder nor a regular file.
 */
export async function hostInstallationDigest(
  root: string,
  controls: PathControls = {},
): Promise<string | null> {
  const files: [string, string][] = [];
  // The job's controls end the hashing at once, also within one file: a halt, never a missing digest.
  const hashed = (signal: AbortSignal) => {
    const walk = async (folder: string): Promise<boolean> => {
      for (const name of await readdir(folder)) {
        signal.throwIfAborted();
        const path = join(folder, name);
        const entry = await lstat(path);
        if (entry.isDirectory()) {
          if (!(await walk(path))) return false;
        } else if (entry.isFile())
          files.push([relative(root, path).split(sep).join('/'), await fileDigest(path, signal)]);
        else return false;
      }
      return true;
    };
    return walk(root);
  };
  try {
    return (await withinPathControls(controls, hashed)) && files.length > 0
      ? installationDigest(files)
      : null;
  } catch (error) {
    if (error instanceof PathResolutionStopped) throw error;
    return null;
  }
}

// The job's abort and deadline, checked between steps of a lookup.
function checkControls(controls: PathControls): void {
  if (controls.signal?.aborted) throw new PathResolutionStopped('aborted');
  if (controls.deadline !== undefined && Date.now() >= controls.deadline)
    throw new PathResolutionStopped('deadline');
}

// The manifests that mark the root of a native client's package around its `bin` folder: the
// standalone layout (`bin`, `codex-resources`, `codex-path`) and an npm package.
const PACKAGE_MANIFESTS = ['codex-package.json', 'package.json'] as const;

/**
 * The installation root of a native client: the folder of its executable's real path (links and
 * junctions resolved); when that folder is `bin` and the folder above it holds a package manifest,
 * that package root, so that the resources beside `bin` are part of it. Null when the executable
 * cannot be resolved.
 */
export async function nativeInstallationRoot(executable: string): Promise<string | null> {
  let folder: string;
  try {
    folder = dirname(await realpath(executable));
  } catch {
    return null;
  }
  if (basename(folder) !== 'bin') return folder;
  const root = dirname(folder);
  for (const manifest of PACKAGE_MANIFESTS) {
    try {
      if ((await lstat(join(root, manifest))).isFile()) return root;
    } catch {
      // Not this manifest.
    }
  }
  return folder;
}

// How the parts of a key are learned: a command through the client's own launcher, and, natively,
// the files of the client's installation root.
export interface PartsSource {
  readonly executable: string;
  readonly launcher: 'native' | 'wsl';
  readonly distribution: string | null;
  readonly platform: NodeJS.Platform;
  readonly run: (
    executable: string,
    args: readonly string[],
    controls?: PathControls,
  ) => Promise<ProcessOutcome>;
}

// A helper call the job's controls ended: a halt of the job, never a gap that starts a probe. An
// expiry of the call's own time limit before the job's deadline stays an ordinary failure.
function stoppedByControls(answer: ProcessOutcome, controls: PathControls): void {
  if (answer.aborted || controls.signal?.aborted) throw new PathResolutionStopped('aborted');
  if (answer.expired && controls.deadline !== undefined && Date.now() >= controls.deadline)
    throw new PathResolutionStopped('deadline');
}

const SUM_LINE = /^([0-9a-f]{64}) [ *](\/.+)$/u;

// In WSL: the client's package resolved from its launcher link (an npm launcher script names the
// package root two folders up), every file of it by `sha256sum`, and the system's bubblewrap.
async function wslInstallationDigest(
  source: PartsSource,
  controls: PathControls,
): Promise<string | null> {
  const lines = (outcome: ProcessOutcome) => {
    stoppedByControls(outcome, controls);
    return outcome.code === 0 ? outcome.stdout.split('\n').filter((line) => line !== '') : null;
  };
  const run = (executable: string, args: readonly string[]) =>
    source.run(executable, args, controls);
  const resolved = lines(await run('/usr/bin/readlink', ['-f', source.executable]));
  if (resolved?.length !== 1 || !posix.isAbsolute(resolved[0]!)) return null;
  const launcher = resolved[0]!;
  const root = launcher.endsWith('/bin/codex.js')
    ? posix.dirname(posix.dirname(launcher))
    : posix.dirname(launcher);
  const sums = lines(
    await run('/usr/bin/find', [root, '-type', 'f', '-exec', '/usr/bin/sha256sum', '{}', '+']),
  );
  if (sums === null || sums.length === 0) return null;
  const files: [string, string][] = [];
  for (const line of sums) {
    const match = SUM_LINE.exec(line);
    if (!match || !match[2]!.startsWith(`${root}/`)) return null;
    files.push([match[2]!.slice(root.length + 1), match[1]!]);
  }
  const bwrap = lines(await run('/usr/bin/sha256sum', ['/usr/bin/bwrap']));
  const system = bwrap === null ? 'absent' : (SUM_LINE.exec(bwrap[0] ?? '')?.[1] ?? null);
  if (system === null) return null;
  files.push(['/usr/bin/bwrap', system]);
  return installationDigest(files);
}

// Why the key parts of a Codex adapter could not be learned: the version call threw, its answer is
// no version, reading the installation threw, the installation cannot be named, or the parts fall
// outside their form. The message is the thrown error's, whole: whoever records it redacts and cuts
// it.
export type PartsGapReason =
  | 'version_call_failed'
  | 'version_unreadable'
  | 'installation_unreadable'
  | 'installation_unknown'
  | 'parts_invalid';

export interface PartsGap {
  readonly reason: PartsGapReason;
  readonly message: string | null;
}

export type PartsAnswer =
  | { readonly parts: QualificationParts; readonly gap: null }
  | { readonly parts: null; readonly gap: PartsGap };

/** A probe entry of a job; when the probe ran because a Codex key could not be learned, why. */
export interface JobProbeEntry extends ProbeEntry {
  readonly gap?: PartsGap;
}

// Whole, so that a caller can redact it before it cuts it.
const thrownMessage = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : `thrown ${typeof error}`;

/**
 * The key parts of one adapter and profile, or the reason they cannot be learned exactly; then
 * nothing is remembered and the probe runs as before. Nothing here throws for a call that fails.
 */
export async function codexQualificationAnswer(
  source: PartsSource,
  profile: Pick<ModelProfile, 'model' | 'effort'>,
  hostDigest: (
    root: string,
    controls?: PathControls,
  ) => Promise<string | null> = hostInstallationDigest,
  // The job's signal and deadline: a step they stop throws `PathResolutionStopped`, a halt of the
  // job, never a gap that starts a fresh probe.
  controls: PathControls = {},
  imageCheck = false,
): Promise<PartsAnswer> {
  const gap = (reason: PartsGapReason, message: string | null = null): PartsAnswer => ({
    parts: null,
    gap: { reason, message },
  });
  checkControls(controls);
  let answer: ProcessOutcome;
  try {
    answer = await source.run(source.executable, ['--version'], controls);
  } catch (error) {
    if (error instanceof PathResolutionStopped) throw error;
    return gap('version_call_failed', thrownMessage(error));
  }
  stoppedByControls(answer, controls);
  const version = answer.code === 0 ? answer.stdout.trim() : '';
  if (!VERSION.test(version)) return gap('version_unreadable');
  let installationSha256: string | null = null;
  try {
    if (source.launcher === 'wsl')
      installationSha256 = await wslInstallationDigest(source, controls);
    else {
      const root = await nativeInstallationRoot(source.executable);
      if (root !== null)
        installationSha256 = await withinPathControls(controls, () => hostDigest(root, controls));
    }
    checkControls(controls);
  } catch (error) {
    if (error instanceof PathResolutionStopped) throw error;
    return gap('installation_unreadable', thrownMessage(error));
  }
  if (installationSha256 === null) return gap('installation_unknown');
  const parts: QualificationParts = {
    client: 'codex-cli',
    launcher: source.launcher,
    distribution: source.launcher === 'wsl' ? source.distribution : null,
    backend:
      source.launcher === 'wsl' || source.platform === 'linux'
        ? 'linux'
        : source.platform === 'win32'
          ? 'mxc'
          : 'seatbelt',
    version,
    installationSha256,
    model: profile.model,
    effort: profile.effort,
    builder: qualificationBuilder(imageCheck),
  };
  return isParts(parts) ? { parts, gap: null } : gap('parts_invalid');
}

/** The key parts of one adapter and profile, or null when a part cannot be learned exactly. */
export async function codexQualificationParts(
  source: PartsSource,
  profile: Pick<ModelProfile, 'model' | 'effort'>,
  hostDigest: (root: string) => Promise<string | null> = hostInstallationDigest,
): Promise<QualificationParts | null> {
  return (await codexQualificationAnswer(source, profile, hostDigest)).parts;
}

export interface QualifiedProbeInput {
  readonly probe: ProbeInput;
  // The folder of the remembered qualifications, the maximum age and the clock.
  readonly folder: string;
  readonly maxAgeDays: number;
  readonly now: () => number;
  // The key parts of a Codex adapter for the active profile, or the reason they cannot be learned,
  // under the job's controls: a lookup they stop throws `PathResolutionStopped`.
  readonly parts: (
    adapter: ProviderAdapter,
    profile: ModelProfile,
    controls: PathControls,
  ) => Promise<PartsAnswer>;
}

/** The read confinement an adapter runs under: its own, `strict` when it names none. */
export function adapterConfinement(adapter: ProviderAdapter): ReadConfinement {
  return adapter.confinement?.kind ?? 'strict';
}

/**
 * The probe gate of a job. The Codex CLI under `non-strict` starts without a probe and without an
 * entry: the job's record names the confinement. Under `strict` a remembered pass of the adapter's
 * key lets it start without a model call; otherwise the probe runs once: a pass is remembered, a
 * failure forgets any pass of that key. When the key parts cannot be learned, the probe runs and its
 * entry names the reason. Every other adapter is probed per job as before. Everything is keyed by
 * the active profile of the request. A lookup the job's controls stop answers bare `false` without
 * a probe: dispatch reads the halt from its own controls.
 */
export function qualifiedProbe(
  input: QualifiedProbeInput,
  onProbe: (entry: JobProbeEntry) => void,
): ProfileProbe {
  return async (request) => {
    const adapter = selectedAdapter(input.probe, request);
    const { profile } = request;
    if (adapter?.id !== CODEX_CLIENT)
      return profileProbe(input.probe, (entry) => onProbe({ ...entry, qualification: null }))(
        request,
      );
    if (adapterConfinement(adapter) === 'non-strict') return true;
    let answer: PartsAnswer;
    try {
      answer = await input.parts(adapter, profile, {
        signal: request.signal,
        deadline: request.deadline,
      });
    } catch (error) {
      // A halt is no gap: no fresh probe starts.
      if (error instanceof PathResolutionStopped) return false;
      throw error;
    }
    const { parts, gap } = answer;
    const key = parts === null ? null : qualificationKey(parts);
    if (key !== null) {
      const stored = await readQualification(input.folder, key, input.now(), input.maxAgeDays);
      if (stored.state === 'valid') {
        onProbe({
          channel: request.adapter,
          billing: request.billing,
          provider: adapter.provider,
          profile: profile.id,
          model: profile.model,
          effort: profile.effort,
          passed: true,
          failed: [],
          trace: null,
          outcome: null,
          diagnostic: null,
          call: null,
          qualification: 'remembered',
          qualifiedAt: stored.record.qualifiedAt,
        });
        return true;
      }
    }
    const entries: ProbeEntry[] = [];
    let passed: Awaited<ReturnType<ProfileProbe>>;
    try {
      passed = await profileProbe(input.probe, (entry) => entries.push(entry))(request);
    } finally {
      const entry = entries[0];
      // A pass is remembered when its key is known and the record can be written (else the next
      // job probes again); a failure, or a probe that threw, forgets any pass of the key.
      let qualification: ProbeEntry['qualification'] = 'failed';
      if (entry?.passed === true) {
        qualification = 'probed';
        if (parts !== null)
          try {
            await writeQualification(input.folder, parts, input.now());
            qualification = 'qualified';
          } catch {
            qualification = 'probed';
          }
      } else if (key !== null) await forgetQualification(input.folder, key);
      // A probe that ran because the key parts could not be learned names why.
      if (entry !== undefined)
        onProbe({ ...entry, qualification, ...(gap === null ? {} : { gap }) });
    }
    return passed;
  };
}
