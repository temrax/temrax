// Shared-kernel seams of verification evidence (record 0004 decisions 9 to 11, record 0005
// decision 6, record 0008 decisions 3 to 5). Stack adapters and verify both depend on these and
// never on each other; the entry layer supplies the adapters, transports and stores.
import { createHash } from 'node:crypto';
import {
  ConfigRefusal,
  evidenceDefaults,
  fromVersion2,
  fromVersion4,
  refsCollide,
  type EffectiveConfig,
  type EvidenceSettings,
} from '@temrax/schema/config';
import {
  parseStackResponse,
  stackRequestText,
  StackProtocolRefusal,
  type Qualification,
  type RunnerEvidence,
  type StackOperation,
  type StackOutputs,
  type StackRefusalReason,
  type StepDraft,
} from '@temrax/schema/stack-protocol';
import { stepIdentity, type StepBody } from '@temrax/schema/verify';
import type { EvidenceDestination } from '@temrax/schema/config';

export { evidenceDefaults } from '@temrax/schema/config';
export type { EvidenceDestination, EvidenceSettings, UnknownPolicy } from '@temrax/schema/config';
export type {
  CaseDetail,
  EvidenceFile,
  InventoryFile,
  Qualification,
  RunnerEvidence,
  StackOperation,
  StackOutputs,
  StackRefusalReason,
  StepDraft,
} from '@temrax/schema/stack-protocol';

/**
 * The evidence settings of an effective configuration; versions 1 to 3 get the defaults. A version 2
 * or 3 project may name an observation namespace whose ref root meets a default evidence ref; it
 * still reads as before, but evidence then refuses `invalid_reference` rather than write into the
 * observation namespace (REQ-VERIFY-021), which version 4 refuses on reading.
 */
export function evidenceSettings(config: EffectiveConfig): EvidenceSettings {
  if (fromVersion4(config)) return config.evidence;
  if (fromVersion2(config)) {
    const root = 'refs/temrax/' + config.observation.namespace;
    const { approvalRef, markerRef } = evidenceDefaults.git;
    if (refsCollide(approvalRef, root) || refsCollide(markerRef, root))
      throw new ConfigRefusal('invalid_reference', 'effective');
  }
  return evidenceDefaults;
}

/**
 * How one request reaches an out-of-process stack adapter (record 0004 decision 10). `exchange`
 * starts the adapter that protected configuration names, from the installation and with a fixed
 * argument vector, writes `request` to its stdin and returns its stdout once its end is confirmed
 * with exit code 0; anything else throws. The core reads nothing before the end, so the adapter
 * cannot call back, and nothing of a request reaches the adapter's arguments.
 */
export interface StackTransport {
  exchange(request: string): Promise<string>;
}
/** Why a stack call gave no usable answer: the reader's refusal code or a failed transport. */
export type StackFailure = StackProtocolRefusal['code'] | 'transport_failed';
export type StackResult<K extends StackOperation> =
  | { readonly outcome: 'answered'; readonly output: StackOutputs[K] }
  | { readonly outcome: 'refused'; readonly reason: StackRefusalReason }
  | { readonly outcome: 'invalid'; readonly reason: StackFailure };
export interface StepGroup {
  readonly group: string;
  readonly members: readonly string[];
}
/**
 * The five parts of a stack adapter (REQ-STACK-001) as calls over the protocol for one bound
 * tree. Every answer is read with `parseStackResponse`; a refused or invalid answer is never
 * success, zero or empty, and the caller blocks (selection `UNKNOWN`, the obligation `blocked`, a
 * missing inventory stops the start).
 */
export interface StackAdapter {
  /** Contract and register as data: path classes, test kinds, runners, risk classes, fixed steps. */
  describe(): Promise<StackResult<'describe'>>;
  /** Layout: the path class of each path, `null` when unmapped. */
  layout(paths: readonly string[]): Promise<StackResult<'layout'>>;
  /** Affected tests and groups of the changed paths, and the unmapped ones. */
  affected(changed: readonly string[]): Promise<StackResult<'affected'>>;
  /** Required steps with commands as data, runner qualification and input binding. */
  steps(groups: readonly StepGroup[]): Promise<StackResult<'steps'>>;
  /**
   * Executable cases per step before any dispatch (REQ-VERIFY-016), with the reports of the
   * listing commands the core ran for steps that have one.
   */
  inventory(
    steps: readonly StepBody[],
    reports?: readonly { readonly step: string; readonly report: string }[],
    exact?: boolean,
  ): Promise<StackResult<'inventory'>>;
  /** Case evidence and capture fingerprint of a finished step's report. */
  evidence(
    step: StepBody,
    report: string,
    exit: number | null,
    reportDigest?: string,
  ): Promise<StackResult<'evidence'>>;
}

/** The stack adapter behind `transport`, bound to the tree `tree` (a full Git object ID). */
export function stackAdapter(transport: StackTransport, tree: string): StackAdapter {
  async function call<K extends StackOperation>(
    operation: K,
    input: Parameters<typeof stackRequestText<K>>[2],
    version: 1 | 2 = 1,
  ): Promise<StackResult<K>> {
    const request = stackRequestText(operation, tree, input, version);
    let response: string;
    try {
      response = await transport.exchange(request);
    } catch {
      return { outcome: 'invalid', reason: 'transport_failed' };
    }
    try {
      const answer = parseStackResponse<K>(response, request);
      return answer.outcome === 'answered'
        ? { outcome: 'answered', output: answer.output }
        : { outcome: 'refused', reason: answer.reason };
    } catch (error) {
      if (error instanceof StackProtocolRefusal) return { outcome: 'invalid', reason: error.code };
      throw error;
    }
  }
  return Object.freeze<StackAdapter>({
    describe: () => call('describe', {}),
    // The protocol requires at least one path. The empty change has exactly one layout.
    layout: async (paths) =>
      paths.length === 0
        ? { outcome: 'answered', output: { classes: [] } }
        : call('layout', { paths }),
    affected: (changed) => call('affected', { changed }),
    steps: (groups) => call('steps', { groups }),
    inventory: (steps, reports = [], exact = false) =>
      call('inventory', { steps, reports }, exact ? 2 : 1),
    evidence: (step, report, exit, reportDigest) =>
      reportDigest === undefined
        ? call('evidence', { step, report, exit })
        : call('evidence', { step, report, exit, reportDigest }, 2),
  });
}

/** A step an adapter proposed, with the identity the core computes (record 0004 decision 4). */
export function identifyStep(draft: StepDraft): StepBody {
  return { id: stepIdentity(draft), ...draft };
}

/**
 * A runner plugin (REQ-STACK-006) as an adapter author implements it inside the adapter process:
 * it qualifies each obligation for its runner and reads its runner's report into evidence. Its
 * answers travel to the core only through the protocol, where they are read exactly.
 */
export interface RunnerPlugin {
  readonly runner: string;
  readonly runnerVersion: number;
  qualify(step: StepDraft): Qualification;
  evidence(report: Uint8Array, step: StepBody, exit: number | null): RunnerEvidence;
}

/**
 * How one runner's test graph reaches verification (REQ-VERIFY-002): the modules each of its tests
 * loads, for impact selection. `produce` returns the graph text for the bound tree `tree` (a full
 * Git object ID) as the runner computes it in that tree's checkout, or throws when it cannot. The
 * entry layer supplies it; verification reads the text exactly, binds it to its tree and runner, and
 * owns the cache.
 */
export interface TestGraphSource {
  readonly runner: string;
  readonly runnerVersion: number;
  produce(tree: string): Promise<string>;
}

/**
 * The marker store (REQ-VCS-007, record 0008 decision 3). `read` gives the stored marker record
 * as text, or `null` when none was ever written; a stored record that cannot be read throws and
 * is never `null`. `compareAndSet` writes `next` only while the stored record still equals
 * `expected` and returns whether it wrote, atomically against every other caller. Callers read
 * each record with `parseVerifyRecord(text, 'marker')` and parse `next` before writing it.
 */
export interface MarkerStore {
  /** Fixed English identifier, for example `git-ref`. */
  readonly kind: string;
  read(): Promise<string | null>;
  compareAndSet(expected: string | null, next: string): Promise<boolean>;
}

/**
 * An evidence store (REQ-VERIFY-018, record 0008 decision 5): content-addressed bytes, local or as
 * CI artifacts. `put` stores the bytes and returns their SHA-256 (lowercase hex); `get` returns
 * the stored bytes of a digest or `null` when there are none. There is no update and no delete.
 */
export interface EvidenceStore {
  readonly destination: EvidenceDestination;
  put(bytes: Uint8Array): Promise<string>;
  get(digest: string): Promise<Uint8Array | null>;
}
export type EvidenceRefusalCode = 'invalid_digest' | 'digest_mismatch';
export class EvidenceRefusal extends Error {
  readonly code: EvidenceRefusalCode;
  constructor(code: EvidenceRefusalCode) {
    super(code);
    this.name = 'EvidenceRefusal';
    this.code = code;
  }
}
const digestPattern = /^[0-9a-f]{64}$/u;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Stores `bytes` and checks the digest the store returned; a wrong digest refuses. */
export async function writeEvidence(store: EvidenceStore, bytes: Uint8Array): Promise<string> {
  const digest = await store.put(bytes);
  if (digest !== sha256(bytes)) throw new EvidenceRefusal('digest_mismatch');
  return digest;
}
/** Reads the bytes of `digest` and re-hashes them; bytes that do not match refuse. */
export async function readEvidence(
  store: EvidenceStore,
  digest: string,
): Promise<Uint8Array | null> {
  if (typeof digest !== 'string' || !digestPattern.test(digest))
    throw new EvidenceRefusal('invalid_digest');
  const bytes = await store.get(digest);
  if (bytes === null) return null;
  if (!(bytes instanceof Uint8Array) || sha256(bytes) !== digest)
    throw new EvidenceRefusal('digest_mismatch');
  return bytes;
}

/** Hash structured runner identity parts without delimiter collisions or exposing test titles. */
export function caseIdentity(runner: string, parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify([runner, ...parts]))
    .digest('hex');
}
