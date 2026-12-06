import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReadConfinement } from '@temrax/core/config';
import { codexBuilderDigest } from '@temrax/router';
import type { ModelProfile, ProcessOutcome, ProfileProbe, ProviderAdapter } from '@temrax/router';
import { decodeJsonText } from '@temrax/schema/json-text';
import { probedProfile, probePrompt, profileProbe } from './probe.ts';
import type { ProbeEntry, ProbeInput } from './probe.ts';

// What a remembered qualification of the `strict` read confinement is bound to: the client and how
// it is launched, its sandbox backend, its version and the digest of its executable, the model and
// effort asked, and the digest of how Temrax builds its profile, audits its trace and words the
// probe. A change of any part is another key, which has no remembered pass.
export interface QualificationParts {
  readonly client: 'codex-cli';
  readonly launcher: 'native' | 'wsl';
  readonly distribution: string | null;
  readonly backend: 'mxc' | 'linux' | 'seatbelt';
  readonly version: string;
  readonly executableSha256: string;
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
  'executableSha256',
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

// The digest of what Temrax adds to a qualification: the argument builder with the audit version,
// and the probe prompt for placeholder canaries.
export function qualificationBuilder(): string {
  return sha256(
    JSON.stringify([
      codexBuilderDigest(),
      probePrompt({ denied: '<denied>', outside: '<outside>' }),
    ]),
  );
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
    typeof value.executableSha256 === 'string' &&
    DIGEST.test(value.executableSha256) &&
    typeof value.model === 'string' &&
    MODEL.test(value.model) &&
    typeof value.effort === 'string' &&
    EFFORT.test(value.effort) &&
    typeof value.builder === 'string' &&
    DIGEST.test(value.builder)
  );
}

// A record read exactly: JSON with no duplicate key or secret shape, the closed shape above, a key
// equal to the digest of its parts, and a time written as Temrax writes it. Anything else is none.
export function parseQualification(text: string): QualificationRecord | null {
  try {
    decodeJsonText(text, RECORD_LIMIT, () => new Error('refused'));
  } catch {
    return null;
  }
  const value: unknown = JSON.parse(text);
  if (
    !isRecord(value) ||
    !hasExactly(value, ['schemaVersion', 'kind', 'key', 'parts', 'qualifiedAt'])
  )
    return null;
  if (value.schemaVersion !== 1 || value.kind !== KIND || !isParts(value.parts)) return null;
  if (typeof value.key !== 'string' || value.key !== qualificationKey(value.parts)) return null;
  if (typeof value.qualifiedAt !== 'string' || !INSTANT.test(value.qualifiedAt)) return null;
  const at = Date.parse(value.qualifiedAt);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value.qualifiedAt) return null;
  return value as unknown as QualificationRecord;
}

export type StoredQualification =
  | { readonly state: 'valid' | 'expired'; readonly record: QualificationRecord }
  | { readonly state: 'missing' | 'refused' };

// The remembered qualification of one key, judged at `now`: valid while younger than the maximum
// age, expired after it; a record that does not read exactly, names another key or a later time
// than `now` is refused and counts as none.
export function readQualification(
  folder: string,
  key: string,
  now: number,
  maxAgeDays: number,
): StoredQualification {
  if (!DIGEST.test(key)) return { state: 'refused' };
  let text: string;
  try {
    text = readFileSync(join(folder, `codex-${key}.json`), 'utf8');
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
export function writeQualification(folder: string, parts: QualificationParts, now: number): string {
  if (!isParts(parts)) throw new TypeError('qualification: parts outside their form');
  mkdirSync(folder, { recursive: true });
  const key = qualificationKey(parts);
  const record: QualificationRecord = {
    schemaVersion: 1,
    kind: KIND,
    key,
    parts,
    qualifiedAt: new Date(now).toISOString(),
  };
  const temporary = join(folder, `.codex-${key}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  try {
    renameSync(temporary, join(folder, `codex-${key}.json`));
  } finally {
    rmSync(temporary, { force: true });
  }
  return key;
}

export interface QualificationListing {
  readonly key: string;
  readonly state: 'valid' | 'expired' | 'refused';
  readonly parts: QualificationParts | null;
  readonly qualifiedAt: string | null;
}

/** Every remembered qualification of the folder, judged at `now`, in key order. */
export function listQualifications(
  folder: string,
  now: number,
  maxAgeDays: number,
): QualificationListing[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names
    .map((name) => RECORD_FILE.exec(name)?.[1])
    .filter((key): key is string => key !== undefined)
    .sort()
    .map((key) => {
      const stored = readQualification(folder, key, now, maxAgeDays);
      return 'record' in stored
        ? {
            key,
            state: stored.state,
            parts: stored.record.parts,
            qualifiedAt: stored.record.qualifiedAt,
          }
        : { key, state: 'refused' as const, parts: null, qualifiedAt: null };
    });
}

// How the parts of a key are learned: a command through the client's own launcher, and the
// executable's bytes where the host can read them.
export interface PartsSource {
  readonly executable: string;
  readonly launcher: 'native' | 'wsl';
  readonly distribution: string | null;
  readonly platform: NodeJS.Platform;
  readonly run: (executable: string, args: readonly string[]) => Promise<ProcessOutcome>;
}

/**
 * The key parts of one adapter and profile, or null when a part cannot be learned exactly; then
 * nothing is remembered and the probe runs as before.
 */
export async function codexQualificationParts(
  source: PartsSource,
  profile: Pick<ModelProfile, 'model' | 'effort'>,
): Promise<QualificationParts | null> {
  const answer = await source.run(source.executable, ['--version']);
  const version = answer.code === 0 ? answer.stdout.trim() : '';
  if (!VERSION.test(version)) return null;
  let executableSha256: string | null = null;
  if (source.launcher === 'native') {
    try {
      executableSha256 = sha256(readFileSync(source.executable));
    } catch {
      return null;
    }
  } else {
    const sum = await source.run('/usr/bin/sha256sum', [source.executable]);
    executableSha256 = sum.code === 0 ? (/^([0-9a-f]{64})\s/u.exec(sum.stdout)?.[1] ?? null) : null;
  }
  if (executableSha256 === null) return null;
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
    executableSha256,
    model: profile.model,
    effort: profile.effort,
    builder: qualificationBuilder(),
  };
  return isParts(parts) ? parts : null;
}

export interface QualifiedProbeInput {
  readonly probe: ProbeInput;
  readonly confinement: ReadConfinement;
  // The folder of the remembered qualifications, the maximum age and the clock.
  readonly folder: string;
  readonly maxAgeDays: number;
  readonly now: () => number;
  // The key parts of a Codex adapter, or null when they cannot be learned.
  readonly parts: (
    adapter: ProviderAdapter,
    profile: ModelProfile,
  ) => Promise<QualificationParts | null>;
}

const CODEX = 'codex-cli';

/**
 * The probe gate of a job under its read confinement. Under `non-strict` the Codex CLI starts
 * without a probe and without an entry: the job's record names the confinement. Under `strict` a
 * remembered pass of the adapter's key lets it start without a model call; otherwise the probe runs
 * once, and only a pass is remembered. Every other adapter is probed per job as before.
 */
export function qualifiedProbe(
  input: QualifiedProbeInput,
  onProbe: (entry: ProbeEntry) => void,
): ProfileProbe {
  return async (request) => {
    const adapter = input.probe.adapters.find(
      (entry) => entry.id === request.adapter && entry.billing === request.billing,
    );
    const profile = adapter && probedProfile(input.probe, adapter);
    if (adapter?.id !== CODEX || profile === undefined)
      return profileProbe(input.probe, (entry) => onProbe({ ...entry, qualification: null }))(
        request,
      );
    if (input.confinement === 'non-strict') return true;
    const parts = await input.parts(adapter, profile);
    if (parts !== null) {
      const stored = readQualification(
        input.folder,
        qualificationKey(parts),
        input.now(),
        input.maxAgeDays,
      );
      if (stored.state === 'valid') {
        onProbe({
          channel: request.adapter,
          billing: request.billing,
          model: profile.model,
          effort: profile.effort,
          passed: true,
          failed: [],
          trace: null,
          qualification: 'remembered',
          qualifiedAt: stored.record.qualifiedAt,
        });
        return true;
      }
    }
    // A pass is remembered when its key is known and the record can be written; a write that fails
    // leaves the pass unremembered, so the next job probes again.
    const remember = (passed: boolean) => {
      if (!passed || parts === null) return false;
      try {
        writeQualification(input.folder, parts, input.now());
        return true;
      } catch {
        return false;
      }
    };
    return profileProbe(input.probe, (entry) => {
      const remembered = remember(entry.passed);
      onProbe({
        ...entry,
        qualification: !entry.passed ? 'failed' : remembered ? 'qualified' : 'probed',
      });
    })(request);
  };
}
