// The record sources `temrax observe` reads besides the client sessions: each a kind of result file,
// found below the folders the host or the command names, bound to its delivery through the
// candidate it names and read by its adapters. A new source is a new entry of `resultSources`;
// the command reads every entry the same way.
import type { TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import { parseResult, ResultRefusal } from '@temrax/schema';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import {
  routerProbeGateSource,
  routerResultSource,
  routerResultSourceFor,
  TelemetryRecordRefusal,
  verifyResultSource,
  verifyTimingSource,
  workResultBinding,
  workResultSourceFor,
} from '@temrax/telemetry';
import type { AttemptBilling, WorkTimes } from '@temrax/telemetry';
import type { TestRun } from './observe-refused.ts';

export interface ResultReading {
  readonly newerVersion?: boolean;
  readonly candidate: string | null;
  readonly sources: readonly [TelemetrySource, ...TelemetrySource[]];
  readonly review?: { job: string; base: string; head: string; attempts: number } | undefined;
  /** The job of a QA plan. Its candidate is the merge base, so only its stored record places it. */
  readonly qa?: string;
  /** The job of a picture check. Never binds to the merge base and never counts as a review. */
  readonly image?: string;
  /** Fixed role attached to the result's events when the result itself carries none. */
  readonly role?: string;
  readonly work?: ReturnType<typeof workResultBinding>;
  /** How a test run ended. An event of the journal has no place for the reason. */
  readonly tested?: TestRun;
}

/** How one kind of result file is found, bound to its candidate and read. */
export interface ResultKind {
  readonly roots: readonly string[];
  readonly file: string;
  readonly bytes: number;
  /** The default adapter, also used to count files refused before reading. */
  readonly adapter: string;
  inspect(record: TelemetryRecord, digest: string): ResultReading;
}

/** What a result source needs to know of one run. */
export interface ResultSourceInput {
  readonly routerResults: readonly string[];
  readonly verifyResults: readonly string[];
  readonly workTimes: (job: string) => WorkTimes | null;
  /** The results whose job record is read, with each attempt's billing as the record keeps it. */
  readonly covered: ReadonlyMap<string, readonly AttemptBilling[] | null>;
}

/** The router's result file name: only files of exactly this name below a results folder are read. */
export const RESULT_FILE = 'result.json';
/** The verify result file `temrax verify run` writes; only files of exactly this name are read. */
export const VERIFY_RESULT_FILE = 'verify-result.json';
export const RESULT_BYTES = 1024 * 1024;

function workReading(input: ResultSourceInput, record: TelemetryRecord): ResultReading {
  try {
    const work = workResultBinding(record);
    return {
      candidate: work.head,
      work,
      sources: [workResultSourceFor(input.workTimes(work.job))],
    };
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
    return { candidate: null, sources: [workResultSourceFor(null)] };
  }
}

// Only candidate lookup skips a leading UTF-8 mark. The adapters and
// verification witnesses must still judge the original file bytes.
export function candidateRecord(record: TelemetryRecord): TelemetryRecord {
  const { bytes } = record;
  return bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? { bytes: bytes.subarray(3) }
    : record;
}

const textOf = (record: TelemetryRecord) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(record.bytes);

// Router results: a result of another format is one gap of the result source; its probe gates are
// not known. A result whose job record is read has its probe calls there, so its probe gates are not
// inferred again.
const routerResults = (input: ResultSourceInput): ResultKind => ({
  roots: input.routerResults,
  file: RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: routerResultSource.adapter,
  inspect(record, digest) {
    try {
      const version = routerResultSource.observeVersion(record);
      if (version === '2') return workReading(input, record);
      if (version !== '1' && version !== '3')
        return { candidate: null, sources: [routerResultSource] };
      const result = parseResult(textOf(record));
      const known = input.covered.get(digest);
      const hasAttachments = (result.binding?.attachments.length ?? 0) > 0;
      const sameCommit =
        result.binding !== null && result.binding.candidate === result.binding.base;
      const isImage =
        (result.operation === 'role' && hasAttachments) ||
        (result.operation === 'review' && sameCommit && hasAttachments);
      return {
        ...(result.operation === 'qa'
          ? { candidate: null, qa: result.job }
          : isImage
            ? {
                candidate: sameCommit ? null : (result.binding?.candidate ?? null),
                image: result.job,
                role: 'image-checker',
              }
            : { candidate: sameCommit ? null : (result.binding?.candidate ?? null) }),
        review:
          !isImage && result.operation === 'review' && result.binding
            ? {
                job: result.job,
                base: result.binding.base,
                head: result.binding.candidate,
                attempts: result.attempts.length,
              }
            : undefined,
        sources:
          known === undefined
            ? [routerResultSource, routerProbeGateSource]
            : [routerResultSourceFor(known)],
      };
    } catch (error) {
      if (error instanceof ResultRefusal || error instanceof TelemetryRecordRefusal)
        return { candidate: null, sources: [routerResultSource] };
      throw error;
    }
  },
});

// The live verify result source: the `verify-result` adapter restricted to the verify result format
// versions 1 and 2 written by `temrax verify run`. A file of the earlier recorded format
// found among live results is an unknown format version here, a gap and never an outcome.
const liveVerifyResultSource: TelemetrySource = Object.freeze({
  ...verifyResultSource,
  formatVersions: Object.freeze(['1', '2']),
});

// Verify results of `temrax verify run`: the candidate is read by the format's own reader; a file
// it refuses is journaled without a delivery and becomes one gap of the source, never an outcome.
const verifyResults = (input: ResultSourceInput): ResultKind => ({
  roots: input.verifyResults,
  file: VERIFY_RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: verifyResultSource.adapter,
  inspect(record) {
    try {
      const { candidate, timing, reason } = parseVerifyResult(textOf(record));
      return {
        candidate,
        tested: { head: candidate, at: timing.endedAt, reason },
        sources: [liveVerifyResultSource, verifyTimingSource],
      };
    } catch (error) {
      if (error instanceof VerifyResultRefusal || error instanceof TypeError)
        return {
          candidate: null,
          sources: [liveVerifyResultSource],
          newerVersion:
            error instanceof VerifyResultRefusal && error.code === 'unsupported_version',
        };
      throw error;
    }
  },
});

/** Every result source, in the order the command reads them. */
export const resultSources: readonly ((input: ResultSourceInput) => ResultKind)[] = [
  routerResults,
  verifyResults,
];
