// P plans on the read-only group tree from the protected base. A team confirmation can
// exclude optional groups. Single-user plans carry the complete selection.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ghCommand } from '@temrax/core';
import { operationSettings } from '@temrax/core/config';
import type { CiVerifyPlan } from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
import type { ContractHead, BasePlan, PlanScaffold } from '@temrax/schema/verify';
import {
  canonicalJson,
  canonicalText,
  chooseConfirmation,
  environmentProfileDigest,
  isAncestor,
  isConfirmation,
  planBinding,
  planServerRun,
  PublishedStoreRefusal,
  readPublishedApprovals,
  readPublishedContracts,
  recordDigest,
  repositoryHead,
  usesRepositoryHead,
  resolveCommit,
  treeOf,
  VerifyRefusal,
  writeReadOnlyTree,
  type GitRepository,
  type StoredConfirmation,
  type ToolCommand,
} from '@temrax/verify';
import { resolveQueueSubject } from '@temrax/gate';
import { ownRepository, queueSubjectSeams } from './gate-queue-run.ts';
import { scheduleParts, suiteEnvironment } from './queue-parts.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { ownCheckout } from './checkout-owner.ts';
import { placesOf } from './places.ts';
import { pullRequestNumber, repositoryName } from './review-input.ts';
import { gitExecutable, hostPath } from './settings.ts';
import {
  checkQueueBase,
  checkQueueMirror,
  githubSite,
  singleUserOnly,
  queueServer,
} from './github-site.ts';
import { FetchRefusal, transportOf } from './records-fetch.ts';
import { readContract } from './verify.ts';
import {
  PlanStopped,
  planCandidate,
  readBase,
  knownEnvironment,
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
  '--gh': 'value',
} as const;

const COMMIT = /^[0-9a-f]{40}$/u;
const commitValue = (value: string, name: string) => {
  if (!COMMIT.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes a full commit ID`);
  return value;
};

/** `--remote`, as G takes it: an https URL or a full path. */
function remoteOf(remote: string): string {
  try {
    transportOf(remote);
    queueServer(remote);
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
      readonly contractRevisions?: Awaited<ReturnType<typeof readPublishedContracts>>['revisions'];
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
  if (input.remote === null) {
    const repo = { repository: input.repository!, git: input.git };
    singleUserOnly((await githubSite(repo)).host, 'The queue server check');
    await checkQueueBase(repo, input.base);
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
  }
  if (input.gh === null)
    throw new CliRefusal('invalid_option', 'option --remote needs --gh for the queue entry');
  const folder = join(input.work, 'own');
  mkdirSync(folder);
  const target = await ownRepository(input.git, folder);
  await checkQueueMirror(input.remote, input.git, input.base);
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
  let contract: ContractHead | undefined;
  let contractRevisions:
    Awaited<ReturnType<typeof readPublishedContracts>>['revisions'] | undefined;
  if (usesRepositoryHead(configuration.config, subject.contract)) {
    contract = repositoryHead();
  } else {
    const contractRef = configuration.settings.git.contractRef;
    if (contractRef === undefined)
      return { outcome: 'refused', reason: 'contract_unreadable', entry };
    try {
      ({ revisions: contractRevisions } = await readPublishedContracts({
        ...target,
        ref: contractRef,
      }));
      contract = contractRevisions.find((revision) => revision.digest === subject.contract)?.head;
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
    ...(contractRevisions === undefined ? {} : { contractRevisions }),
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
    // Without a remote the caller supplies the pull request and head.
    for (const name of ['--pull-request', '--head']) requiredValue(options, name);
  }
  // The forms of the explicit subject options; the contract file is read after every form check.
  const givenForm =
    explicit.length === 0
      ? null
      : {
          pullRequest: Number(pullRequestNumber(requiredValue(options, '--pull-request'))),
          head: commitValue(requiredValue(options, '--head'), '--head'),
          contract:
            options.value('--contract') === undefined
              ? null
              : hostPath(host, requiredValue(options, '--contract'), '--contract'),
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
      ...(options.flag('--parts') && options.value('--pin-tag') === undefined
        ? {}
        : { tag: requiredValue(options, '--pin-tag') }),
      commit: requiredValue(options, '--pin-commit'),
    },
  };
  // Every option form is checked; only now is the contract file read.
  const given: GivenSubject | null =
    givenForm === null
      ? null
      : {
          ...givenForm,
          contract:
            givenForm.contract === null ? repositoryHead() : readContract(givenForm.contract),
        };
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

  const environment = knownEnvironment(host);
  const profile: Profile = { environment, tools };
  const plannedAt = (host.now ?? (() => new Date()))().toISOString();
  const profileDigest = environmentProfileDigest(environment, tools);
  const places = verifyPlaces(placesOf(host.home).state);
  mkdirSync(places.root, { recursive: true });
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
    const configuration = await readBase(target, base);
    let confirmed: {
      approval: StoredConfirmation['approval'];
      scaffold: PlanScaffold;
      basePlan: BasePlan;
    } | null = null;
    if (operationSettings(configuration.config).mode === 'team') {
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
        if (
          approval.subject.base !== base &&
          (await isAncestor(target, approval.subject.base, base))
        )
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
      confirmed = {
        approval: chosen.approval,
        scaffold: confirmedScaffold as PlanScaffold,
        basePlan: confirmedBasePlan as BasePlan,
      };
    }

    // The server's plan from a read-only work tree of Q: its files read, none executed.
    const folder = join(work, 'q');
    const written = await writeReadOnlyTree(target, group, folder, base);
    if (typeof written !== 'number')
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: 'unsupported_submodule',
        detail: written,
      });
    const planned = await ownCheckout(host, folder, (owned) =>
      planCandidate({
        queueRepository: repository,
        host,
        candidate: target,
        head: group,
        checkout: folder,
        base,
        contract,
        profile,
        profileDigest,
        places: owned,
      }),
    );
    const binding = planBinding({
      head: group,
      tree,
      base,
      contract,
      profile: profileDigest,
      basePlan: planned.basePlan,
    });
    const decided = planServerRun(confirmed, { binding, basePlan: planned.basePlan, head });
    if (decided.outcome !== 'run')
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: decided.outcome,
        ...(decided.outcome === 'confirmation_stale' ? { condition: decided.reason } : {}),
      });

    // P's artifact: the manifest and the records V needs.
    const carried = [
      planned.basePlan,
      contract,
      ...(confirmed ? [confirmed.approval, confirmed.scaffold, confirmed.basePlan] : []),
    ];
    const texts = new Map(carried.map((record) => [recordDigest(record), canonicalText(record)]));
    // The contract chain (row M7.6f): every revision of the bound head's package in the published
    // contract store at B, read exactly. V's checkout holds no record, and its checkContract
    // resolves the whole chain; no other record of the store travels.
    const contractRef = configuration.settings.git.contractRef;
    if (
      contract.schemaVersion === 2 &&
      contractRef !== undefined &&
      !usesRepositoryHead(configuration.config, binding.contract)
    ) {
      let revisions: Awaited<ReturnType<typeof readPublishedContracts>>['revisions'];
      if (resolved.contractRevisions !== undefined) {
        revisions = resolved.contractRevisions;
      } else {
        try {
          ({ revisions } = await readPublishedContracts({ ...target, ref: contractRef }));
        } catch (error) {
          if (!(error instanceof PublishedStoreRefusal)) throw error;
          return line(EXIT.domainBlocked, { outcome: 'unplanned', reason: 'contract_unreadable' });
        }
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
      // The fixed wire field binds the source of the selection. In single-user
      // mode that source is the base plan itself, already in the artifact.
      confirmation: confirmed ? recordDigest(confirmed.approval) : binding.basePlan,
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
      submodules: planned.submodules,
      ...(schedule ? { parts: schedule.parts, slowestMs: schedule.slowestMs } : {}),
      // The digest of the manifest's bytes: P's job output, by which G binds P's artifact.
      manifest: createHash('sha256').update(text, 'utf8').digest('hex'),
      path: decided.path,
      ...(confirmed ? { confirmation: recordDigest(confirmed.approval) } : { selection: 'full' }),
      obligations: decided.obligations.length,
    });
  } catch (error) {
    if (error instanceof PlanStopped)
      return line(EXIT.domainBlocked, {
        outcome: 'unplanned',
        reason: error.stop,
        ...(error.stop === 'unsupported_submodule' ? { detail: error.detail } : {}),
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
