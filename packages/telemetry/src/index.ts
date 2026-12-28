// Versioned telemetry adapters (REQ-OBS-005, REQ-CORE-011). They depend on `schema` and `core`
// only; the entry layer reads the records and hands their bytes over.
export { antigravityTranscriptSourceFor } from './antigravity-transcript.ts';
export { attributeUsage } from './attribution.ts';
export type { Attribution, AttributionResult, WorkUnit } from './attribution.ts';
export { folds, folderKey, hookWorktree } from './worktree.ts';
export {
  claudeHookSource,
  projectClaudeHookInput,
  projectClaudeHookRecord,
  HOOK_INPUT_BYTES,
  HOOK_RECORD_BYTES,
} from './claude-hook.ts';
export { claudeTranscriptSource } from './claude-transcript.ts';
export { codexRolloutSource, createCodexRolloutReading } from './codex-rollout.ts';
export { githubPullSource } from './github-pull.ts';
export { gitMergeSource } from './git-merge.ts';
export {
  localGateSource,
  roleResultSource,
  verdictSource,
  storedVerdictSource,
  teamReviewLines,
} from './governance-record.ts';
export { queueBinding, queueGateSourceFor } from './queue-run.ts';
export { recordGap, recordLimit, repositoryName } from './record-source.ts';
export { readTelemetryRecord, type ReadingContext } from './read.ts';
export { openRecordFile, readRecordFile } from './record-file.ts';
export { TelemetryRecordRefusal, textLines } from './record.ts';
export {
  attemptBillingsOf,
  jobRecordIdentity,
  routerJobRecordSource,
} from './router-job-record.ts';
export { routerProbeGateSource } from './router-probe-gate.ts';
export { routerResultSource, routerResultSourceFor } from './router-result.ts';
export type { AttemptBilling } from './router-result.ts';
export {
  callingSession,
  startedByClient,
  fileSession,
  keepMark,
  MARK_BYTES,
  markedRole,
  parseMark,
  ROUTED_WORKER,
  type JobMark,
  type MarkClient,
  type SessionMark,
  workJobPseudonym,
} from './session-mark.ts';
export { verifyResultSource, verifyTimingSource } from './verify-result.ts';
export { attemptSourceFor, greenStepPlan, readGreenSteps } from './verify-step.ts';
export { workResultBinding, workResultSourceFor, type WorkTimes } from './work-result.ts';
