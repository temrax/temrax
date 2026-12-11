// The record sources `temrax observe` reads besides the client sessions: each a kind of result file,
// found below the folders the host or the command names, bound to its delivery through the
// candidate it names and read by its adapters. A new source is a new entry of `resultSources`;
// the command reads every entry the same way.
import type { TelemetrySource } from '@temrax/core/observation';
import { parseResult, ResultRefusal } from '@temrax/schema';
import { parseVerifyResult, VerifyResultRefusal } from '@temrax/schema/verify-result';
import {
  routerProbeGateSource,
  routerResultSource,
  routerResultSourceFor,
  verifyResultSource,
} from '@temrax/telemetry';
import type { AttemptBilling } from '@temrax/telemetry';

/** How one kind of result file is found, bound to its candidate and read. */
export interface ResultKind {
  readonly roots: readonly string[];
  readonly file: string;
  readonly bytes: number;
  /** The adapter whose source counts the files read and refused. */
  readonly adapter: string;
  /** The candidate a result names (`null` for none), or `undefined` when the text is no result. */
  candidate(text: string): string | null | undefined;
  /**
   * The sources that read a result file; `readable` is whether its own reader accepted it, and
   * `digest` is the SHA-256 of its bytes.
   */
  sources(readable: boolean, digest: string): readonly TelemetrySource[];
}

/** What a result source needs to know of one run. */
export interface ResultSourceInput {
  readonly routerResults: readonly string[];
  readonly verifyResults: readonly string[];
  /** The results whose job record is read, with each attempt's billing as the record keeps it. */
  readonly covered: ReadonlyMap<string, readonly AttemptBilling[] | null>;
}

/** The router's result file name: only files of exactly this name below a results folder are read. */
export const RESULT_FILE = 'result.json';
/** The verify result file `temrax verify run` writes; only files of exactly this name are read. */
export const VERIFY_RESULT_FILE = 'verify-result.json';
export const RESULT_BYTES = 1024 * 1024;

// Router results: a result of another format is one gap of the result source; its probe gates are
// not known. A result whose job record is read has its probe calls there, so its probe gates are not
// inferred again.
const routerResults = (input: ResultSourceInput): ResultKind => ({
  roots: input.routerResults,
  file: RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: routerResultSource.adapter,
  candidate(text) {
    try {
      const result = parseResult(text);
      return result.binding === null ? null : result.binding.candidate;
    } catch (error) {
      if (error instanceof ResultRefusal || error instanceof TypeError) return undefined;
      throw error;
    }
  },
  // With its job record, each attempt's events carry the billing the record keeps.
  sources: (readable, digest) =>
    !readable
      ? [routerResultSource]
      : input.covered.has(digest)
        ? [routerResultSourceFor(input.covered.get(digest) ?? null)]
        : [routerResultSource, routerProbeGateSource],
});

// The live verify result source: the `verify-result` adapter restricted to the verify result format
// version 1, the only format `temrax verify run` writes. A file of the earlier recorded format
// found among live results is an unknown format version here, a gap and never an outcome.
const liveVerifyResultSource: TelemetrySource = Object.freeze({
  ...verifyResultSource,
  formatVersions: Object.freeze(['1']),
});

// Verify results of `temrax verify run`: the candidate is read by the format's own reader; a file
// it refuses is journaled without a delivery and becomes one gap of the source, never an outcome.
const verifyResults = (input: ResultSourceInput): ResultKind => ({
  roots: input.verifyResults,
  file: VERIFY_RESULT_FILE,
  bytes: RESULT_BYTES,
  adapter: verifyResultSource.adapter,
  candidate(text) {
    try {
      return parseVerifyResult(text).candidate;
    } catch (error) {
      if (error instanceof VerifyResultRefusal || error instanceof TypeError) return undefined;
      throw error;
    }
  },
  sources: () => [liveVerifyResultSource],
});

/** Every result source, in the order the command reads them. */
export const resultSources: readonly ((input: ResultSourceInput) => ResultKind)[] = [
  routerResults,
  verifyResults,
];
