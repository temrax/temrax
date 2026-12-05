// The shard job of a dispatched CI run (REQ-VCS-008): `temrax verify --ci-shard --ci-out <folder>`,
// as the workflow `renderWorkflow` writes runs it with the `ci-dispatch` record in
// `TEMRAX_CI_REQUEST` and the shard's index in `TEMRAX_CI_SHARD`. The record, the index and the
// CI's own variables are the external boundary and are read exactly; the shard result is bound to
// the record's repository, head and nonce, the CI run and exactly the steps dealt to the shard.
//
// It executes nothing. The record names steps by identity only: the CI checkout holds no plan
// approval, base or contract head, so no step can pass admission there, and no step runs outside an
// admitted plan. Every obligation of the shard is reported `blocked` with no evidence, so a
// collection of the run is never green (fail closed); running a shard's steps in CI is later work.
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { writeShardResult } from '@temrax/ci-github-actions';
import { parseCiRecord, type CiShardResult } from '@temrax/schema/ci';
import { isWorkingTreeClean, resolveCommit, untrustedConfigurationKeys } from '@temrax/verify';
import type { Host } from './host.ts';
import { requiredValue } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { gitExecutable } from './settings.ts';

/** The operation token of the shard job and the options it takes. */
export const CI_SHARD = '--ci-shard';
export const CI_SHARD_OPTIONS: OptionSpec = { '--ci-out': 'value', '--git': 'value' };

// A folder name inside the checkout: one segment, no separator, not `.` or `..`.
const FOLDER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const RUN_ID = /^[1-9][0-9]{0,15}$/u;
const SHARD = /^[1-9][0-9]?$/u;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u;

function canonical(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A variable of the job's environment by its exact name; anything else is refused. */
function variable(host: Host, name: string, form: RegExp | null): string {
  const value = Object.hasOwn(host.environment, name) ? host.environment[name] : undefined;
  if (value === undefined || (form !== null && !form.test(value)))
    throw new CliRefusal('ci_environment', `the job variable ${name} is missing or malformed`);
  return value;
}

export async function ciShard(host: Host, options: ParsedOptions): Promise<ExitCode> {
  const out = requiredValue(options, '--ci-out');
  if (!FOLDER.test(out))
    throw new CliRefusal('invalid_option', 'option --ci-out takes a folder name in the checkout');
  const git = gitExecutable(host, options);
  const workspace = variable(host, 'GITHUB_WORKSPACE', null);
  // One root for Git, the tree check and the artifact folder: the workspace as the operating system
  // resolves it. A path with `..`, a link or another spelling on its way is refused, never resolved.
  if (!isAbsolute(workspace) || workspace.includes('\0') || canonical(workspace) !== workspace)
    throw new CliRefusal(
      'ci_environment',
      'the job variable GITHUB_WORKSPACE is no canonical path',
    );
  const sha = variable(host, 'GITHUB_SHA', COMMIT);
  const repository = variable(host, 'GITHUB_REPOSITORY', REPOSITORY);
  const run = variable(host, 'GITHUB_RUN_ID', RUN_ID);
  if (!Number.isSafeInteger(Number(run)))
    throw new CliRefusal('ci_environment', 'the job variable GITHUB_RUN_ID is malformed');
  const index = Number(variable(host, 'TEMRAX_CI_SHARD', SHARD));
  let record;
  try {
    record = parseCiRecord(variable(host, 'TEMRAX_CI_REQUEST', null), 'ci-dispatch');
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal('ci_request_refused', 'the dispatch record is refused');
  }
  const steps = record.shards[index - 1];
  if (steps === undefined)
    throw new CliRefusal('ci_request_refused', 'the dispatch record has no such shard');
  // The job runs for the record's repository and at its head, as the collection checks again.
  if (repository.toLowerCase() !== record.repository.toLowerCase() || sha !== record.head)
    throw new CliRefusal('ci_unbound', 'the job does not run the dispatched repository and head');
  const checkout = { repository: workspace, git };
  if ((await untrustedConfigurationKeys(checkout)).length > 0)
    throw new CliRefusal('ci_unbound', 'the checkout has a Git configuration that could steer Git');
  if ((await resolveCommit(checkout, 'HEAD')) !== record.head)
    throw new CliRefusal('ci_unbound', 'the checkout is not at the dispatched head');
  if (!(await isWorkingTreeClean(checkout, record.head)))
    throw new CliRefusal('ci_unbound', 'the checkout is not exactly the dispatched tree');

  // The artifact folder is made fresh inside the checkout: an entry already at its name (a link the
  // tree holds, a file, an earlier folder) could lead the writes elsewhere and is refused.
  const folder = join(workspace, out);
  if (entryExists(folder))
    throw new CliRefusal('ci_unbound', 'the artifact folder exists already in the checkout');

  const result: CiShardResult = {
    schemaVersion: 1,
    kind: 'ci-shard-result',
    repository: record.repository,
    head: record.head,
    nonce: record.nonce,
    run,
    shard: index,
    shards: record.shards.length,
    obligations: steps.map((step) => ({ step, outcome: 'blocked', evidence: [] })),
  };
  mkdirSync(folder, { mode: 0o700 });
  writeShardResult(folder, JSON.stringify(result));
  host.write(
    JSON.stringify({
      command: 'verify',
      operation: 'ci-shard',
      exit: EXIT.domainBlocked,
      outcome: 'blocked',
      reason: 'execution_unavailable',
      message:
        'CI execution is not available yet: no step of this shard ran, and every obligation is reported blocked',
      shard: index,
      shards: record.shards.length,
      obligations: steps.length,
    }),
  );
  return EXIT.domainBlocked;
}
