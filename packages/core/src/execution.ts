// Shared-kernel seams of execution (record 0002 decisions 7, 11 and 14, record 0005 decision 6,
// record 0007 decisions 6 to 9, record 0008 decision 2). Resource adapters and slots both depend on
// these and never on each other; the entry layer supplies the adapters.
import { join } from 'node:path';
import {
  ConfigRefusal,
  executionDefaults,
  type EffectiveConfig,
  type ExecutionSettings,
  type ResourceConfig,
  type ResourceProvider,
} from '@temrax/schema/config';

export { executionDefaults } from '@temrax/schema/config';
export type {
  ExecutionSettings,
  NoneResource,
  PostgresDockerResource,
  ResourceConfig,
  ResourceProvider,
  SlotSettings,
} from '@temrax/schema/config';

/** The hold a lease belongs to; an adapter derives every name it creates from `acquisition`. */
export interface LeaseHolder {
  /** 32 lowercase hex digits, the hold's `acquisition` in the slot-state record. */
  readonly acquisition: string;
  readonly entry: 'load' | 'window';
}
export interface LeaseRequest {
  readonly resource: ResourceConfig;
  readonly holder: LeaseHolder;
  /** Epoch milliseconds by which the lease is granted or refused. */
  readonly deadline: number;
  readonly signal?: AbortSignal;
}
/** Structured reasons of every refusal, cancellation or unconfirmed end (REQ-CORE-012). */
export type ResourceReason =
  | 'unavailable'
  | 'deadline_passed'
  | 'cancelled'
  | 'conflict'
  | 'invalid_settings'
  | 'tool_failed'
  | 'end_unconfirmed';
export type LeaseOutcome =
  | {
      readonly outcome: 'leased';
      /** What the slot state records: letters, digits, `.`, `_`, `-`, at most 64 characters. */
      readonly lease: string;
      /** Values handed to the protected run, for example a connection address; never persisted. */
      readonly environment: Readonly<Record<string, string>>;
    }
  | { readonly outcome: 'refused'; readonly reason: ResourceReason };
/** `ended` only when nothing of the lease remains; anything not proven is `unconfirmed`. */
export type EndOutcome =
  | { readonly outcome: 'ended' }
  | { readonly outcome: 'refused' | 'unconfirmed'; readonly reason: ResourceReason };
/** What a provider knows; an unknown value is `null`, never `false` or empty. */
export interface ResourceStatus {
  readonly available: boolean | null;
  readonly leases: readonly string[] | null;
  readonly reason: ResourceReason | null;
}
/**
 * A resource provider (REQ-SLOTS-002, REQ-CORE-007). The adapter reads the output of every tool it
 * runs exactly; its answer here is an in-process value, and what slots persist of it is read back
 * through the slot-state schema. `release` is the holder's own end of a lease, `cancel` ends work
 * in progress for a holder, `reap` removes what a holder proven ended left, with or without a
 * recorded lease.
 */
export interface ResourceAdapter {
  readonly provider: ResourceProvider;
  readonly adapterVersion: number;
  lease(request: LeaseRequest): Promise<LeaseOutcome>;
  release(resource: ResourceConfig, holder: LeaseHolder, lease: string): Promise<EndOutcome>;
  status(resource: ResourceConfig): Promise<ResourceStatus>;
  cancel(resource: ResourceConfig, holder: LeaseHolder): Promise<EndOutcome>;
  reap(resource: ResourceConfig, holder: LeaseHolder, lease: string | null): Promise<EndOutcome>;
}
/**
 * The replaceable destination of slot state (record 0008 decisions 2 and 3). `read` gives the
 * stored slot-state record as text, or `null` when none was ever written; a stored record that
 * cannot be read throws and is never `null`. `compareAndSet` writes `next` only while the stored
 * record still equals `expected` and returns whether it wrote, atomically against every other
 * caller of the same destination. Slots parse `next` with `parseSlotState` before writing it.
 */
export interface SlotBackend {
  /** Fixed English identifier, for example `file`. */
  readonly kind: string;
  read(): Promise<string | null>;
  compareAndSet(expected: string | null, next: string): Promise<boolean>;
}
export interface BoundResource {
  readonly resource: ResourceConfig;
  readonly adapter: ResourceAdapter;
}

const stateDirPattern =
  /^(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)(?=.{1,32}$)[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

/** The execution settings of an effective configuration; versions 1 and 2 get the defaults. */
export function executionSettings(config: EffectiveConfig): ExecutionSettings {
  return config.schemaVersion === 1 || config.schemaVersion === 2
    ? executionDefaults
    : config.execution;
}

/**
 * The execution settings of verify runs: those of `executionSettings(config)`, with the slot state
 * folder `evidence.verify.stateDir` where version 4 or 5 names one, so verify runs and other holders of
 * `execution.slots` do not wait for each other. Absent, and in versions 1 to 3, the folder is
 * `execution.slots.stateDir`. The schema reads both names by one rule; `slotStateLocation` checks
 * the folder again where it is used.
 */
export function verifyExecutionSettings(config: EffectiveConfig): ExecutionSettings {
  const settings = executionSettings(config);
  const stateDir =
    config.schemaVersion === 4 || config.schemaVersion === 5 || config.schemaVersion === 6
      ? config.evidence.verify.stateDir
      : undefined;
  if (stateDir === undefined) return settings;
  return Object.freeze({ ...settings, slots: Object.freeze({ ...settings.slots, stateDir }) });
}

/**
 * Pairs each configured resource with the supplied adapter of its provider, so a replacement
 * adapter, a stub included, needs no change to slots. A provider without an adapter, or an adapter
 * that names another provider, refuses `invalid_reference`.
 */
export function bindResources(
  settings: ExecutionSettings,
  adapters: ReadonlyMap<ResourceProvider, ResourceAdapter>,
): ReadonlyMap<string, BoundResource> {
  const bound = new Map<string, BoundResource>();
  for (const resource of settings.resources) {
    const adapter = adapters.get(resource.provider);
    if (adapter === undefined || adapter.provider !== resource.provider)
      throw new ConfigRefusal('invalid_reference', 'effective');
    if (bound.has(resource.name)) throw new ConfigRefusal('invalid_document', 'effective');
    bound.set(resource.name, { resource, adapter });
  }
  return bound;
}

/**
 * The folder of slot-state records: `<stateRoot>/execution/<stateDir>`. The name is one lowercase
 * segment, so the folder never reaches the supervisor's job directories beside it; it is never a
 * job directory itself.
 */
export function slotStateLocation(stateRoot: string, stateDir: string): string {
  if (typeof stateDir !== 'string' || !stateDirPattern.test(stateDir))
    throw new ConfigRefusal('invalid_document', 'effective');
  return join(stateRoot, 'execution', stateDir);
}
