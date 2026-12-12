// `temrax gate queue-plan`: job P of the queue run (stage 1b, row M7.6a; the M7.6 design note,
// section 2). Trusted like G, it plans the server's side before V: it takes the architect's
// confirmation for the pull request head from the approval store, writes a read-only work tree of the
// group commit Q (its files read, none executed), plans the server's base plan there with the base's
// configuration, decides the path and the obligations, and writes P's artifact folder for V:
// `manifest.json` (`ci-verify-plan`) and the records it carries as `evidence/<sha256>`. Without a
// confirmation that can hold it writes nothing and answers why.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  actionsApi,
  chooseDonor,
  ownWorkflowUrl,
  type ActionsApi,
  type DonorChoice,
} from '@temrax/ci-github-actions';
import { ghCommand } from '@temrax/core';
import { CiRefusal } from '@temrax/core/ci';
import type { CiVerifyPlan } from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
import type { ContractHead } from '@temrax/schema/verify';
import {
  canonicalJson,
  canonicalText,
  chooseBasis,
  chooseConfirmation,
  environmentProfileDigest,
  HistoryRefusal,
  isAncestor,
  isConfirmation,
  planBinding,
  planServerRun,
  readHistory,
  carriedBasis,
  PublishedStoreRefusal,
  readPublishedApprovals,
  readPublishedContracts,
  recordDigest,
  resolveCommit,
  treeOf,
  VerifyRefusal,
  writeReadOnlyTree,
  type GitRepository,
  type History,
  type StoredConfirmation,
  type ToolCommand,
} from '@temrax/verify';
import { resolveQueueSubject } from '@temrax/gate';
import { ownRepository, queueSubjectSeams } from './gate-queue-run.ts';
import { scheduleParts, suiteEnvironment } from './queue-parts.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import { pullRequestNumber, repositoryName } from './review-input.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { FetchRefusal, transportOf } from './records-fetch.ts';
import { readContract } from './verify.ts';
import {
  PlanStopped,
  planCandidate,
  readBase,
  stepEnvironment,
  verifyPlaces,
  type Profile,
} from './verify-plan.ts';

/** The options of `temrax gate queue-plan`; none answers for a check. */
export const GATE_QUEUE_PLAN_OPTIONS = {
  '--parts': 'flag',
  '--repository': 'value',
  // Row M7.6e: the repository Q, H and the published records are fetched from, as G's `--remote`.
  // With it P resolves the pull request, its head and the chosen contract itself, with G's readers;
  // `--pull-request`, `--head` and `--contract`, when given too, must agree.
  '--remote': 'value',
  '--repository-name': 'value',
  '--pull-request': 'value',
  '--base': 'value',
  '--head': 'value',
  '--group': 'value',
  '--contract': 'value',
  '--run-id': 'value',
  '--attempt': 'value',
  '--workflow-ref': 'value',
  '--workflow-sha': 'value',
  '--pin-tag': 'value',
  '--pin-commit': 'value',
  '--out': 'value',
  '--git': 'value',
  '--node': 'value',
  // Stage 1b, row M7.6b: the GitHub CLI the donor of the run's history is found with. Without it
  // the run has no donor, and every growth basis is `missing`.
  '--gh': 'value',
} as const;

const COMMIT = /^[0-9a-f]{40}$/u;
const commitValue = (value: string, name: string) => {
  if (!COMMIT.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes a full commit ID`);
  return value;
};

/**
 * The donor of this run's history, through the run's own listing (`chooseDonor` of the CI
 * adapter). B's first parent comes from Git; the donor runs this run's own required workflow, whose
 * URL the run's own entry at its group commit names; a platform call that refuses means no donor.
 */
export async function historyDonor(
  api: ActionsApi,
  repository: string,
  target: GitRepository,
  run: { readonly id: string; readonly base: string; readonly group: string },
  workflow: { readonly ref: string; readonly sha: string },
): Promise<DonorChoice> {
  const { base } = run;
  const baseParent = await resolveCommit(target, `${base}^1`);
  if (baseParent === null) return { outcome: 'none', reason: 'no_run' };
  try {
    const workflowUrl = await ownWorkflowUrl(api, run);
    if (workflowUrl === null) return { outcome: 'none', reason: 'own_run_unknown' };
    return await chooseDonor(api, { repository, base, baseParent, workflow, workflowUrl });
  } catch (error) {
    if (error instanceof CiRefusal) return { outcome: 'none', reason: 'artifact_unreadable' };
    throw error;
  }
}

/** `--remote`, as G takes it: an https URL or a full path. */
function remoteOf(remote: string): string {
  try {
    transportOf(remote);
  } catch (error) {
    if (error instanceof FetchRefusal)
      throw new CliRefusal('invalid_option', 'option --remote takes an https URL or a full path');
    throw error;
  }
  return remote;
}

/** The subject P plans: the repository it reads, the pull request, its head H and the contract. */
type SubjectOf =
  | {
      readonly outcome: 'resolved';
      readonly target: GitRepository;
      readonly pullRequest: number;
      readonly head: string;
      readonly contract: ContractHead;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: string;
      readonly detail?: Readonly<Record<string, unknown>>;
      /** The pull request and head P read from Q's entry before it refused, when it got that far. */
      readonly entry: { readonly pullRequest: number; readonly head: string } | null;
    };

/**
 * The subject of P's plan. With `--repository` it is the explicit options. With `--remote` (row
 * M7.6e) P reads it as G does: Q's queue entry, Q and H, and the published records fetched into its
 * own repository through G's seams, `resolveQueueSubject` for the pull request, H and the chosen
 * contract's digest, and the contract head from the published contract store; explicit options,
 * when given too, must agree (`subject_mismatch`). A step that fails refuses with G's reason.
 */
async function subjectOf(input: {
  readonly host: Host;
  readonly work: string;
  readonly git: string;
  readonly repository: string | undefined;
  readonly remote: string | null;
  readonly gh: string | null;
  readonly name: string;
  readonly base: string;
  readonly group: string;
  readonly given: GivenSubject | null;
}): Promise<SubjectOf> {
  const { host, given } = input;
  if (input.remote === null)
    return {
      outcome: 'resolved',
      target: {
        repository: input.repository!,
        git: input.git,
      },
      pullRequest: given!.pullRequest,
      head: given!.head,
      contract: given!.contract,
    };
  if (input.gh === null)
    throw new CliRefusal('invalid_option', 'option --remote needs --gh for the queue entry');
  const folder = join(input.work, 'own');
  mkdirSync(folder);
  const target = await ownRepository(input.git, folder);
  const resolved = await resolveQueueSubject(
    queueSubjectSeams({
      git: target,
      folder,
      remote: input.remote,
      name: input.name,
      group: input.group,
      base: input.base,
      runner: host.github?.(input.gh) ?? ghCommand({ program: input.gh }),
    }),
  );
  if (resolved.outcome === 'refused')
    return {
      outcome: 'refused',
      reason: resolved.reason.code,
      detail: resolved.reason.detail,
      entry: resolved.entry,
    };
  const { subject } = resolved;
  const entry = { pullRequest: subject.pullRequest, head: subject.head };
  // The chosen head from the published contract store at the configuration of B.
  const configuration = await readBase(target, input.base);
  // Resolving refused before for a configuration without a contract store (`records_refused`).
  const contractRef = configuration.settings.git.contractRef;
  if (contractRef === undefined)
    return { outcome: 'refused', reason: 'contract_unreadable', entry };
  let contract: ContractHead | undefined;
  try {
    contract = (await readPublishedContracts({ ...target, ref: contractRef })).revisions.find(
      (revision) => revision.digest === subject.contract,
    )?.head;
  } catch (error) {
    if (error instanceof PublishedStoreRefusal)
      return {
        outcome: 'refused',
        reason: 'contract_unreadable',
        detail: { reason: error.reason },
        entry,
      };
    throw error;
  }
  if (contract === undefined)
    return {
      outcome: 'refused',
      reason: 'contract_unstored',
      detail: { contract: subject.contract },
      entry,
    };
  if (
    given !== null &&
    (given.pullRequest !== subject.pullRequest ||
      given.head !== subject.head ||
      recordDigest(given.contract) !== subject.contract)
  )
    return {
      outcome: 'refused',
      reason: 'subject_mismatch',
      detail: {
        given: {
          pullRequest: given.pullRequest,
          head: given.head,
          contract: recordDigest(given.contract),
        },
        resolved: {
          pullRequest: subject.pullRequest,
          head: subject.head,
          contract: subject.contract,
        },
      },
      entry,
    };
  return {
    outcome: 'resolved',
    target,
    pullRequest: subject.pullRequest,
    head: subject.head,
    contract,
  };
}

/** What the explicit options name of the subject, or `null` when none of them is given. */
interface GivenSubject {
  readonly pullRequest: number;
  readonly head: string;
  readonly contract: ContractHead;
}

/** `temrax gate queue-plan [options]`. */
export async function gateQueuePlan(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_QUEUE_PLAN_OPTIONS);
  const gitProgram = gitExecutable(host, options);
  const repository = repositoryName(requiredValue(options, '--repository-name'));
  const base = commitValue(requiredValue(options, '--base'), '--base');
  const group = commitValue(requiredValue(options, '--group'), '--group');
  const remoteOption = options.value('--remote');
  const repositoryOption = options.value('--repository');
  if ((remoteOption === undefined) === (repositoryOption === undefined))
    throw new CliRefusal('invalid_option', 'name exactly one of --repository and --remote');
  const ghOption = options.value('--gh');
  if (remoteOption !== undefined && ghOption === undefined)
    throw new CliRefusal('invalid_option', 'option --remote needs --gh for the queue entry');
  const gh = ghOption === undefined ? null : hostPath(host, ghOption, '--gh');
  const remote = remoteOption === undefined ? null : remoteOf(remoteOption);
  const repositoryPath =
    repositoryOption === undefined ? undefined : hostPath(host, repositoryOption, '--repository');
  const explicit = ['--pull-request', '--head', '--contract'].filter(
    (name) => options.value(name) !== undefined,
  );
  if (remoteOption === undefined || explicit.length > 0) {
    // Without --remote all three are required; with it, all three or none.
    for (const name of ['--pull-request', '--head', '--contract']) requiredValue(options, name);
  }
  // The forms of the explicit subject options; the contract file is read after every form check.
  const givenForm =
    explicit.length === 0
      ? null
      : {
          pullRequest: Number(pullRequestNumber(requiredValue(options, '--pull-request'))),
          head: commitValue(requiredValue(options, '--head'), '--head'),
          contract: hostPath(host, requiredValue(options, '--contract'), '--contract'),
        };
  const out = hostPath(host, requiredValue(options, '--out'), '--out');
  if (existsSync(out))
    throw new CliRefusal('invalid_option', 'option --out names a folder that exists');
  const nodeOption = options.value('--node');
  const tools = new Map<string, ToolCommand>([
    [
      'node',
      {
        executable: nodeOption === undefined ? host.node : hostPath(host, nodeOption, '--node'),
        args: [],
      },
    ],
  ]);
  // The run and the pin as the wrapper names them; the record's reader checks their forms below.
  const context = {
    run: {
      id: requiredValue(options, '--run-id'),
      attempt: Number(requiredValue(options, '--attempt')),
    },
    workflow: {
      ref: requiredValue(options, '--workflow-ref'),
      sha: requiredValue(options, '--workflow-sha'),
    },
    pin: {
      tag: requiredValue(options, '--pin-tag'),
      commit: requiredValue(options, '--pin-commit'),
    },
  };
  // Every option form is checked; only now is the contract file read.
  const given: GivenSubject | null =
    givenForm === null ? null : { ...givenForm, contract: readContract(givenForm.contract) };
  // What the answer line names of the subject: the explicit options, or what P read.
  const seen: { pullRequest: number | null; head: string | null } = {
    pullRequest: given?.pullRequest ?? null,
    head: given?.head ?? null,
  };
  const line = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(
      JSON.stringify({
        command: 'gate',
        subcommand: 'queue-plan',
        exit,
        pullRequest: seen.pullRequest,
        base,
        head: seen.head,
        group,
        ...fields,
      }),
    );
    return exit;
  };

  const environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const profile: Profile = { environment, tools };
  const plannedAt = (host.now ?? (() => new Date()))().toISOString();
  const profileDigest = environmentProfileDigest(environment, tools);
  const places = verifyPlaces(placesOf(host.home).state);
  for (const folder of [places.root, places.jobs]) mkdirSync(folder, { recursive: true });
  const work = mkdtempSync(join(places.root, 'queue-plan-'));
  try {
    const resolved = await subjectOf({
      host,
      work,
      git: gitProgram,
      repository: repositoryPath,
      remote,
      gh,
      name: repository,
      base,
      group,
      given,
    });
    if (resolved.outcome === 'refused') {
      // The line names what P read from Q's entry once it read it, the explicit options before.
      if (resolved.entry !== null) {
        seen.pullRequest = resolved.entry.pullRequest;
        seen.head = resolved.entry.head;
      }
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: resolved.reason,
        ...(resolved.detail === undefined ? {} : { detail: resolved.detail }),
      });
    }
    const { target, pullRequest, head, contract } = resolved;
    seen.pullRequest = pullRequest;
    seen.head = head;
    const tree = await treeOf(target, group);
    if ((await resolveCommit(target, head)) !== head)
      throw new CliRefusal('commit_unknown', 'option --head names no commit of the repository');
    // The confirmation: the base's approval ref, the chosen head and contract, the base's ancestry.
    const configuration = await readBase(target, base);
    const approvals = await readPublishedApprovals({
      ...target,
      ref: configuration.settings.git.approvalRef,
    });
    const stored: StoredConfirmation[] = [];
    const records = new Map<string, unknown>();
    for (const entry of approvals.records) {
      records.set(entry.digest, entry.record);
      if (entry.kind === 'plan-approval' && isConfirmation(entry.record, configuration.config))
        stored.push({ digest: entry.digest, approval: entry.record });
    }
    const ancestors = new Set<string>();
    for (const { approval } of stored)
      if (approval.subject.base !== base && (await isAncestor(target, approval.subject.base, base)))
        ancestors.add(approval.subject.base);
    const chosen = chooseConfirmation(
      stored,
      { base, head, contract: recordDigest(contract) },
      (older) => ancestors.has(older),
    );
    if (chosen === null)
      return line(EXIT.domainBlocked, { outcome: 'unplanned', reason: 'confirmation_missing' });
    const confirmedScaffold = records.get(chosen.approval.scaffold);
    const confirmedBasePlan = records.get(chosen.approval.binding.basePlan);
    if (confirmedScaffold === undefined || confirmedBasePlan === undefined)
      return line(EXIT.domainBlocked, { outcome: 'unplanned', reason: 'confirmation_unbound' });

    // The server's plan from a read-only work tree of Q: its files read, none executed.
    const folder = join(work, 'q');
    await writeReadOnlyTree(target, group, folder);
    const planned = await planCandidate({
      host,
      candidate: target,
      head: group,
      checkout: folder,
      base,
      contract,
      profile,
      profileDigest,
      places,
    });
    const binding = planBinding({
      head: group,
      tree,
      base,
      contract,
      profile: profileDigest,
      basePlan: planned.basePlan,
    });
    const decided = planServerRun(
      {
        approval: chosen.approval,
        scaffold: confirmedScaffold as never,
        basePlan: confirmedBasePlan as never,
      },
      { binding, basePlan: planned.basePlan, head },
    );
    if (decided.outcome !== 'run')
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: decided.outcome,
        ...(decided.outcome === 'confirmation_stale' ? { condition: decided.reason } : {}),
      });

    // The history: the donor's index, chosen by the run's own listing, read exactly; V takes the
    // growth basis from the same records, and G chooses the donor again on its own.
    const donor =
      gh === null
        ? ({ outcome: 'none', reason: 'no_run' } as const)
        : await historyDonor(
            actionsApi(repository, host.github?.(gh) ?? ghCommand({ program: gh })),
            repository,
            target,
            { id: context.run.id, base, group },
            context.workflow,
          );
    let history: History | null = null;
    if (donor.outcome === 'donor')
      try {
        history = readHistory(donor.content.manifest, donor.content.files);
      } catch (error) {
        if (!(error instanceof HistoryRefusal)) throw error;
      }
    const basis = chooseBasis(history, binding.package, plannedAt);

    // P's artifact: the manifest and the records V needs.
    const carried = [
      planned.basePlan,
      contract,
      chosen.approval,
      confirmedScaffold,
      confirmedBasePlan,
    ];
    const texts = new Map(
      carried.map((record) => [recordDigest(record as never), canonicalText(record as never)]),
    );
    // The basis, never the donor's whole history: the chosen entries (at most two) and their
    // records, an index without entries for `first`, nothing for `missing` and `expired`.
    const carriedHistory = carriedBasis(history, basis);
    if (carriedHistory !== null)
      for (const [digest, text] of carriedHistory.texts) texts.set(digest, text);
    // The contract chain (row M7.6f): every revision of the bound head's package in the published
    // contract store at B, read exactly. V's checkout holds no record, and its checkContract
    // resolves the whole chain; no other record of the store travels.
    const contractRef = configuration.settings.git.contractRef;
    if (contract.schemaVersion === 2 && contractRef !== undefined) {
      let revisions: Awaited<ReturnType<typeof readPublishedContracts>>['revisions'];
      try {
        ({ revisions } = await readPublishedContracts({ ...target, ref: contractRef }));
      } catch (error) {
        if (!(error instanceof PublishedStoreRefusal)) throw error;
        return line(EXIT.domainBlocked, { outcome: 'unplanned', reason: 'contract_unreadable' });
      }
      for (const revision of revisions)
        if (revision.head.package === contract.package)
          texts.set(recordDigest(revision.head), canonicalText(revision.head));
    }
    const schedule = options.flag('--parts')
      ? await scheduleParts(target, planned.basePlan, decided.obligations)
      : null;
    if (schedule) texts.set(recordDigest(schedule.execution), canonicalText(schedule.execution));
    const manifest: CiVerifyPlan = {
      ...(schedule
        ? {
            schemaVersion: 2 as const,
            executionPlan: recordDigest(schedule.execution),
            parts: schedule.parts,
          }
        : { schemaVersion: 1 as const }),
      kind: 'ci-verify-plan',
      repository,
      run: context.run,
      workflow: context.workflow,
      subject: { base, head, group, tree, pullRequest },
      pin: context.pin,
      plannedAt,
      binding: schedule
        ? {
            ...binding,
            profile: environmentProfileDigest(
              suiteEnvironment(host.home, environment, schedule.parts),
              tools,
            ),
          }
        : binding,
      confirmation: chosen.digest,
      path: decided.path,
      groups: decided.groups,
      obligations: decided.obligations,
      records: [...texts.keys()].sort(),
    };
    const text = canonicalJson(manifest);
    try {
      parseCiRecord(text, 'ci-verify-plan');
    } catch {
      throw new CliRefusal(
        'invalid_option',
        'the run, workflow or pin options are not in their forms',
      );
    }
    mkdirSync(join(out, 'evidence'), { recursive: true });
    writeFileSync(join(out, 'manifest.json'), text, { flag: 'wx' });
    for (const [digest, record] of texts)
      writeFileSync(join(out, 'evidence', digest), record, { flag: 'wx' });
    return line(EXIT.passed, {
      outcome: 'planned',
      ...(schedule ? { parts: schedule.parts, slowestMs: schedule.slowestMs } : {}),
      // The digest of the manifest's bytes: P's job output, by which G binds P's artifact.
      manifest: createHash('sha256').update(text, 'utf8').digest('hex'),
      path: decided.path,
      confirmation: chosen.digest,
      obligations: decided.obligations.length,
      history: {
        donor: donor.outcome === 'donor' && history !== null ? donor.run.id : null,
        ...(donor.outcome === 'none'
          ? { reason: donor.reason }
          : history === null
            ? { reason: 'history_unreadable' }
            : {}),
        case: basis.case,
      },
    });
  } catch (error) {
    if (error instanceof PlanStopped)
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: error.stop,
        // Why the stack adapter could not plan its fixed steps, when it names that (row M7.6n).
        ...(error.detail['checks'] === undefined ? {} : { checks: error.detail['checks'] }),
      });
    if (error instanceof VerifyRefusal)
      return line(EXIT.domainBlocked, { outcome: 'unplanned', reason: error.code });
    throw error;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
