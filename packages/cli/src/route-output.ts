import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import type { ReadConfinement } from '@temrax/core/config';
import type { JobResult, ProbeException, WorkResult } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { RouterJobRecord, ReviewTiming } from '@temrax/schema/router-job-record';
import type { Host } from './host.ts';
import {
  JOB_RECORD_FILE,
  jobRecord,
  jobRecordPath,
  jobRecordText,
  resultDigest,
  writeJobRecord,
} from './job-record.ts';
import type { DenyEvidence } from './job-run.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { createOwnFolder, placesOf, realHome } from './places.ts';
import { PROJECT_FILE, projectIdentity, type ProjectIdentity } from './project-identity.ts';
import type { JobProbeEntry } from './qualification.ts';

// The output files of a job, checked before it starts, so that no write after a paid job fails for
// a reason known before: each is a new file in an existing folder, and no two name the same file.
export function checkOutputFiles(host: Host, files: readonly (string | null)[]): void {
  const path = host.platform === 'win32' ? win32 : posix;
  const named = files.filter((file): file is string => file !== null);
  const identity = (file: string) =>
    host.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (new Set(named.map(identity)).size !== named.length)
    throw new CliRefusal(
      'invalid_option',
      'the result, answer and probe record files must be different files',
    );
  for (const file of named) {
    if (existsSync(file))
      throw new CliRefusal(
        'output_exists',
        'the result, answer and probe record files must be new',
      );
    if (statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() !== true)
      throw new CliRefusal(
        'output_folder_missing',
        'the folder of the result, answer and probe record files must exist',
      );
  }
}

// The exit code of a written result: a blocked job, or a finished one whose domain answer allows
// or blocks.
export function resultExit(result: Result | WorkResult): ExitCode {
  if (result.status === 'blocked') return EXIT.jobBlocked;
  if (result.operation === 'review')
    return result.verdictLine === 'VERDICT: APPROVE' ? EXIT.passed : EXIT.domainBlocked;
  return result.reportState === 'finished' ? EXIT.passed : EXIT.domainBlocked;
}

/** The host whose private state folder keeps a copy of each result, and the project it is of. */
export interface Keeper {
  readonly host: Pick<Host, 'home' | 'platform' | 'environment'>;
  readonly project: ProjectIdentity;
}

export async function keeperFor(
  host: Host,
  target: { readonly repository: string; readonly git: string },
  name: string | null = null,
): Promise<Keeper> {
  const project = await projectIdentity(host.platform, target.repository, name, target.git);
  return { host, project };
}

// Keeps the result and its job record below the private state folder, where `temrax observe` finds
// them without an option. A copy that cannot be written, or that would belong to no known project,
// is a warning, never a different result.
function keepResult({ host, project }: Keeper, job: string, result: string, record: string) {
  const folder = join(placesOf(host.home).routerResults, job);
  try {
    if (project.name === null && project.folder === null) throw new Error('project-unknown');
    const { root, routerResults } = placesOf(realHome(host.home));
    const own = join(routerResults, job);
    createOwnFolder(root, own, host.platform, host.environment);
    // The result comes last, so a copy cut short is none.
    for (const [name, text] of [
      [PROJECT_FILE, JSON.stringify(project) + '\n'],
      [JOB_RECORD_FILE, record],
      ['result.json', result],
    ] as const)
      writeFileSync(join(own, name), text, { flag: 'wx', mode: 0o600 });
    return [];
  } catch {
    return [{ code: 'result_not_kept' as const, folder }];
  }
}

// Writes the job record of a job that wrote its result: to `--probe-record` when given, else beside
// the result, and keeps a copy of both. `route`, `review run` and `qa` share it, so all give one
// form. `qa` has no result file of its own, so its job record is only kept. It answers the file, or
// null when no record was written; the job's result and exit stay as they are (claim 7).
export function writeJobRecordOf(
  keeper: Keeper,
  jobId: string,
  resultFile: string | null,
  resultText: string,
  named: string | null,
  job: {
    readonly timing?: ReviewTiming | undefined;
    readonly probes: readonly JobProbeEntry[];
    readonly probeExceptions: readonly ProbeException[];
    readonly deny: DenyEvidence;
    // The router's answer of a job that ran; null when it was refused before dispatch.
    readonly job: Pick<JobResult, 'attempts' | 'switches' | 'requests'> | null | undefined;
  },
  readConfinement: ReadConfinement,
): {
  readonly file: string | null;
  readonly record: RouterJobRecord;
  readonly warnings: ReturnType<typeof keepResult>;
} {
  // Each field by name: a caller may hand over its whole job run, whose own `result` is no digest.
  const record = jobRecord({
    job: jobId,
    result: resultDigest(resultText),
    readConfinement,
    probes: job.probes,
    probeExceptions: job.probeExceptions,
    deny: job.deny,
    attempts: job.job?.attempts ?? [],
    switches: job.job?.switches ?? [],
  });
  const file = resultFile === null ? null : jobRecordPath(resultFile, named);
  const requests = job.job?.requests;
  if (requests?.length && file !== null && file !== resultFile + '.requests.jsonl') {
    // Only numeric evidence. The answer, model parts, tool results and signatures stay out.
    const lines = requests.map(
      ({
        attempt,
        request,
        countedInput,
        billableInput,
        reservationUsd,
        accountBeforeUsd,
        cachedInput,
        exceeded,
      }) =>
        JSON.stringify({
          attempt,
          request,
          countedInput,
          billableInput,
          reservationUsd,
          accountBeforeUsd,
          cachedInput,
          exceeded,
        }),
    );
    try {
      writeFileSync(resultFile + '.requests.jsonl', lines.join('\n') + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
    } catch {
      // Like the job record, additional evidence may never replace a file or change the verdict.
    }
  }
  const written = job.timing
    ? { schemaVersion: 3 as const, kind: 'router-job-record' as const, record, timing: job.timing }
    : record;
  return {
    file: file !== null && writeJobRecord(file, written) ? file : null,
    record,
    warnings: keepResult(keeper, jobId, resultText, jobRecordText(written)),
  };
}
