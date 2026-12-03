import type { ResourceProvider } from './config-types.ts';

/** A process as the supervisor identifies it: process ID and the OS start identity. */
export interface ProcessIdentity {
  readonly pid: number;
  /** Windows: creation time as decimal ticks; POSIX: `<boot id>:<start ticks>`. */
  readonly created: string;
}
/** The supervisor job of a protected run; its directory follows from the acquisition. */
export interface SlotJob {
  readonly generation: number;
  readonly token: string;
}
/** One resource lease of a hold; `lease` is `null` until the adapter has answered. */
export interface LeaseEntry {
  readonly resource: string;
  readonly provider: ResourceProvider;
  readonly adapterVersion: number;
  readonly lease: string | null;
}
export interface CancelRequest {
  readonly requestedAt: string;
  readonly reason: 'requested' | 'runtime_limit';
}
interface Hold {
  /** 32 lowercase hex digits, unique in the record. */
  readonly acquisition: string;
  readonly holder: ProcessIdentity;
  readonly label: string;
  readonly acquiredAt: string;
  /** End of the runtime limit. */
  readonly deadline: string;
  readonly job: SlotJob | null;
  readonly leases: readonly LeaseEntry[];
  readonly cancel: CancelRequest | null;
}
/** A hold of one or more load slots (its lanes). */
export interface LoadHold extends Hold {
  readonly slots: readonly number[];
}
/** The hold of the exclusive window. */
export type WindowHold = Hold;
interface ContenderBase {
  /** The acquisition ID the contender holds under once admitted. */
  readonly acquisition: string;
  readonly holder: ProcessIdentity;
  readonly label: string;
  /** Position in arrival order, taken from the record's revision. */
  readonly arrival: number;
  readonly arrivedAt: string;
  /** End of the acquisition deadline. */
  readonly deadline: string;
}
export type Contender =
  | (ContenderBase & { readonly request: 'load'; readonly lanes: number })
  | (ContenderBase & { readonly request: 'exclusive' });
export interface ReapedEntry {
  readonly acquisition: string;
  readonly entry: 'load' | 'window' | 'waiting';
  readonly holder: ProcessIdentity;
  readonly reapedAt: string;
  readonly reason: 'holder_ended';
}
/** The slot-state record, version 1: one document per slot state location. */
export interface SlotState {
  readonly schemaVersion: 1;
  /** Write counter; also the clock of arrival order. */
  readonly revision: number;
  readonly load: readonly LoadHold[];
  readonly window: WindowHold | null;
  /** Contenders in arrival order. */
  readonly waiting: readonly Contender[];
  /** The latest releases after a crash. */
  readonly reaped: readonly ReapedEntry[];
}
export type SlotStateRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class SlotStateRefusal extends Error {
  readonly code: SlotStateRefusalCode;

  constructor(code: SlotStateRefusalCode) {
    super(code);
    this.name = 'SlotStateRefusal';
    this.code = code;
  }
}
