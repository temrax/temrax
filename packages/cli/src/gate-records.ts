// `temrax gate records`: before the enqueue, the operator's contract choice for the pull request
// head is written, and the published stores are checked in the form they may be published in
// (`docs/design/published-records.md`). It answers each published ref with its tip; it never
// pushes. The caller (the launcher of the own gate) publishes exactly these tips.
import { checkPublishedRecords, writeContractChoice, type PublishedRefusal } from '@temrax/gate';
import {
  recordDigest,
  repositoryHead,
  usesRepositoryHead,
  resolveCommit,
  VerifyRefusal,
  type GitRepository,
} from '@temrax/verify';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { pullRequestNumber, repositoryName } from './review-input.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { readContract } from './verify.ts';
import { PlanStopped, readBase } from './verify-plan.ts';

/** The options of `temrax gate records`. None of them answers for a check. */
export const GATE_RECORDS_OPTIONS = {
  '--repository': 'value',
  '--repository-name': 'value',
  '--pull-request': 'value',
  '--base': 'value',
  '--head': 'value',
  '--contract': 'value',
  '--git': 'value',
} as const;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** The value of a commit option in the full object ID form. */
function commitValue(value: string, name: string): string {
  if (!OBJECT_ID.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes a full commit ID`);
  return value;
}

/** `temrax gate records [options]`. */
export async function gateRecords(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_RECORDS_OPTIONS);
  const git: GitRepository = {
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    git: gitExecutable(host, options),
  };
  const name = repositoryName(requiredValue(options, '--repository-name'));
  const number = pullRequestNumber(requiredValue(options, '--pull-request'));
  const base = commitValue(requiredValue(options, '--base'), '--base');
  const head = commitValue(requiredValue(options, '--head'), '--head');
  const path = options.value('--contract');
  const contract =
    path === undefined ? repositoryHead() : readContract(hostPath(host, path, '--contract'));
  if (contract.schemaVersion !== 2)
    throw new CliRefusal('contract_refused', 'only a version-2 contract head can be chosen');
  const digest = recordDigest(contract);
  let config;
  try {
    // The repository's own Git configuration is read first, then the base's configuration.
    config = (await readBase(git, base)).config;
    if ((await resolveCommit(git, head)) !== head)
      throw new CliRefusal('commit_unknown', 'option --head names no commit of the repository');
  } catch (error) {
    if (error instanceof PlanStopped)
      throw new CliRefusal(error.stop, `the base was refused: ${error.stop}`);
    if (error instanceof VerifyRefusal)
      throw new CliRefusal('git_failed', 'the repository could not be read');
    throw error;
  }
  const out = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(
      JSON.stringify({
        command: 'gate',
        subcommand: 'records',
        exit,
        pullRequest: number,
        base,
        head,
        contract: { package: contract.package, digest },
        ...fields,
      }),
    );
    return exit;
  };
  const refused = (reason: PublishedRefusal) =>
    out(EXIT.domainBlocked, { outcome: 'refused', reason });
  const single = usesRepositoryHead(config, digest);
  if (!single && path === undefined)
    throw new CliRefusal('missing_option', 'team records require --contract');
  const chosen = single
    ? null
    : await writeContractChoice(git, config, {
        repository: name,
        pullRequest: number,
        head,
        contract: digest,
      });
  if (chosen?.status === 'refused') return refused(chosen.reason);
  const checked = await checkPublishedRecords(git, config, name, { afterChoice: chosen });
  if (checked.status === 'refused') return refused(checked.reason);
  const unauthorized = checked.unauthorizedContracts?.get(digest);
  if (unauthorized) return refused(unauthorized);
  return out(EXIT.passed, {
    outcome: 'checked',
    choice: chosen === null ? null : { digest: chosen.digest, repeated: chosen.repeated },
    tips: checked.tips,
    counts: checked.counts,
  });
}
