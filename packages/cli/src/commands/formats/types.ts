// What a reader of one report format gives. It turns bytes into cases or refuses them. It never
// decides whether a run is green; `judge.ts` does, the same way for every format.
export interface ReportCase {
  /** For people only. Names may repeat, so nothing is matched by them. */
  readonly id: string;
  readonly outcome: 'passed' | 'failed' | 'skipped';
  /** The project's own tool ran the case again before it passed. */
  readonly flaky?: boolean;
}

/**
 * Optional display-only sink receiving a failed case's raw failure message together with its
 * zero-based index in the returned `cases` array. Readers invoke it only for accepted reports.
 */
export type FailureMessageSink = (caseIndex: number, message: string) => void;

/** Reads one report from its exact bytes and throws `UnreadableReport` when it cannot. */
export type ReportReader = (
  bytes: Uint8Array,
  onFailure?: FailureMessageSink,
) => readonly ReportCase[];

export class UnreadableReport extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'UnreadableReport';
  }
}
