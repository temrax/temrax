// `temrax verify queue-run`: job V of the queue run (stage 1b, row M7.6a; the M7.6 design note,
// sections 1 to 3). V is untrusted: it runs candidate code. From P's artifact of its own run it takes
// the server's binding and the confirmation, counts the cases in its checkout of the group commit
// (this runs candidate code: the stated residual), builds the scaffold, derives the server approval,
// stores both in its own throwaway approval store, runs exactly P's obligations with the existing
// `verify run`, and writes its artifact folder for G: the `ci-verify-run` manifest and the green
// record, step records and dispatches under their digests. G trusts none of it unbound.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  CiCaseInventory,
  CiVerifyPlan,
  CiVerifyPlanV2,
  CiVerifyRun,
  CiPartStep,
} from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
import type { BasePlan, ContractHead, Confirmation } from '@temrax/schema/verify';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  canonicalJson,
  isConfirmation,
  countCases,
  environmentProfileDigest,
  installCarriedChain,
  localEvidenceStore,
  matchesParts,
  partRunId,
  planServerRun,
  type ExecutionRun,
  planScaffold,
  recordDigest,
  usesRepositoryHead,
  resolveCommit,
  serverApproval,
  storeApproval,
  type BaseConfiguration,
  type GitRepository,
  type ToolCommand,
} from '@temrax/verify';
import { mergeGovernanceSettings, operationSettings } from '@temrax/core/config';
import {
  assignment,
  checkPartTools,
  forExecution,
  partRules,
  suiteEnvironment,
  type MatrixInput,
} from './queue-parts.ts';
import { ownCheckout } from './checkout-owner.ts';
import type { Host } from './host.ts';
import { verificationReports } from './verify-reports.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import {
  countInventory,
  PlanStopped,
  planCandidate,
  readBase,
  stepEnvironment,
  type OwnedPlaces,
  type Profile,
  type PlannedChange,
} from './verify-plan.ts';

/** What V asks of `verify run`: the approval stored, the obligations it covers. */
export interface QueueRunRequest {
  readonly queueRepository: string;
  /** The places of the queue run, which owns the checkout already. */
  readonly places: OwnedPlaces;
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly tools: ReadonlyMap<string, ToolCommand>;
  readonly approval: string;
  readonly fullSelection?: true;
}
/** The existing `verify run` path; its answer line read back. */
export type RunVerify = (
  host: Host,
  request: QueueRunRequest,
) => Promise<{ readonly exit: ExitCode; readonly line: Record<string, unknown> | null }>;

type RunPart = (
  request: QueueRunRequest,
  queue: {
    plan: CiVerifyPlanV2;
    index: number;
    run: string;
    planned: PlannedChange;
    profile: Profile;
    inventory: Awaited<ReturnType<typeof countInventory>>;
  },
) => Promise<{ green: string | null; execution: ExecutionRun | null; reason: string | null }>;

/** Keep the final fresh receipt and the per-file evidence even when the command failed. */
export function partSteps(run: ExecutionRun | null): CiPartStep[] {
  if (run?.outcome !== 'executed') return [];
  const steps: CiPartStep[] = [];
  for (const result of run.obligations) {
    if (result.outcome !== 'passed' && result.outcome !== 'failed') continue;
    const record = result.attempts.at(-1)?.record;
    if (!record) continue;
    const files = (result.evidence?.files ?? [])
      .map(({ path, cases, failed }) => ({ path, cases, failed }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    steps.push({ step: result.step, record, files });
  }
  return steps.sort((a, b) => (a.step < b.step ? -1 : 1));
}

const exactUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/**
 * The contract chain P carried, made the contract store of V's checkout (row M7.6f): the checkout
 * holds the group commit and no record, and `planCandidate`'s `checkContract` resolves the bound
 * head's chain in the store the base's configuration names. A version-1 head needs no store. Any
 * chain that does not stand in for the store refuses `plan_unreadable` before anything runs.
 */
async function installChain(
  target: GitRepository,
  plan: CiVerifyPlan,
  configuration: BaseConfiguration,
  records: ReadonlyMap<string, string>,
  contract: ContractHead,
): Promise<void> {
  if (usesRepositoryHead(configuration.config, plan.binding.contract)) return;
  if (contract.schemaVersion !== 2) return;
  const ref = configuration.settings.git.contractRef;
  if (ref === undefined)
    throw new CliRefusal('plan_unreadable', 'the base configuration names no contract store');
  const heads: ContractHead[] = [];
  for (const text of records.values()) {
    try {
      heads.push(parseVerifyRecord(text, 'contract-head'));
    } catch (error) {
      if (!(error instanceof VerifyRecordRefusal)) throw error;
    }
  }
  const { approvers } = mergeGovernanceSettings(configuration.config);
  const installed = await installCarriedChain(
    { ...target, ref },
    heads,
    plan.binding.contract,
    approvers,
  );
  if (installed.outcome === 'refused')
    throw new CliRefusal(
      'plan_unreadable',
      `the plan's contract chain does not stand in for the store: ${installed.reason}`,
    );
}

/** P's manifest and the records its artifact carries, each under the digest of its bytes. */
function readPlan(folder: string) {
  let plan: CiVerifyPlan;
  let digest: string;
  try {
    const bytes = readFileSync(join(folder, 'manifest.json'));
    digest = sha256(bytes);
    plan = parseCiRecord(exactUtf8.decode(bytes), 'ci-verify-plan');
  } catch {
    throw new CliRefusal('plan_unreadable', 'the plan artifact has no readable manifest');
  }
  const records = new Map<string, string>();
  for (const name of readdirSync(join(folder, 'evidence'))) {
    const bytes = readFileSync(join(folder, 'evidence', name));
    if (sha256(bytes) !== name)
      throw new CliRefusal('plan_unreadable', 'a plan record is not under its digest');
    records.set(name, exactUtf8.decode(bytes));
  }
  if (
    plan.schemaVersion === 2 &&
    canonicalJson([...records.keys()].sort()) !== canonicalJson(plan.records)
  )
    throw new CliRefusal('plan_unreadable', 'the plan carries a different set of records');
  return { plan, records, digest };
}

/**
 * `temrax verify queue-run`: V's whole job. `repository` is V's checkout of the group commit, `plan`
 * P's artifact folder of the same run, `out` the folder V uploads. Answers `ran` with the green
 * record's digest, or `failed`; either way the manifest is written, so G can bind what V did.
 */
export function verifyQueueRun(
  host: Host,
  input: QueueRunInput,
  runVerify: RunVerify,
  runPart?: RunPart,
): Promise<ExitCode> {
  return ownCheckout(host, input.repository, (places) =>
    queueRunIn(places, host, input, runVerify, runPart),
  );
}

interface QueueRunInput {
  readonly repository: string;
  readonly git: string;
  readonly planFolder: string;
  readonly matrix?: MatrixInput;
  readonly out: string;
  /** V's own attempt of the run; P may have run in an earlier one. */
  readonly attempt: number;
  readonly tools: ReadonlyMap<string, ToolCommand>;
}

async function queueRunIn(
  places: OwnedPlaces,
  host: Host,
  input: QueueRunInput,
  runVerify: RunVerify,
  runPart?: RunPart,
): Promise<ExitCode> {
  if (existsSync(input.out))
    throw new CliRefusal('invalid_option', 'option --out names a folder that exists');
  const { plan, records, digest } = readPlan(input.planFolder);
  const part = assignment(plan, digest, input.matrix);
  const record = <K extends 'base-plan' | 'contract-head' | 'plan-approval' | 'plan-scaffold'>(
    digest: string,
    kind: K,
  ) => {
    const text = records.get(digest);
    if (text === undefined)
      throw new CliRefusal('plan_unreadable', `the plan does not carry ${kind}`);
    return parseVerifyRecord(text, kind);
  };
  const original: BasePlan = record(plan.binding.basePlan, 'base-plan');
  const basePlan = plan.schemaVersion === 2 ? record(plan.executionPlan, 'base-plan') : original;
  const contract: ContractHead = record(plan.binding.contract, 'contract-head');
  const target: GitRepository = { repository: input.repository, git: input.git };
  const line = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(JSON.stringify({ command: 'verify', operation: 'queue-run', exit, ...fields }));
    return exit;
  };
  if ((await resolveCommit(target, 'HEAD')) !== plan.subject.group)
    throw new CliRefusal(
      'checkout_mismatch',
      'the checkout is not the group commit the plan names',
    );
  const configuration = await readBase(target, plan.subject.base);
  let confirmation: Confirmation | null = null;
  if (operationSettings(configuration.config).mode === 'team') {
    if (plan.confirmation === plan.binding.basePlan)
      throw new CliRefusal('plan_unreadable', 'a team confirmation is missing');
    const approval = record(plan.confirmation, 'plan-approval');
    if (!isConfirmation(approval, configuration.config))
      throw new CliRefusal(
        'plan_unreadable',
        'the team confirmation must match the protected base',
      );
    confirmation = approval;
  } else if (plan.confirmation !== plan.binding.basePlan) {
    throw new CliRefusal(
      'plan_unreadable',
      'the single-user selection must come from the original plan',
    );
  }
  const decision = planServerRun(
    confirmation === null
      ? null
      : {
          approval: confirmation,
          basePlan: record(confirmation.binding.basePlan, 'base-plan'),
          scaffold: record(confirmation.scaffold, 'plan-scaffold'),
        },
    { binding: plan.binding, basePlan: original, head: plan.subject.head },
  );
  if (
    input.attempt < plan.run.attempt ||
    decision.outcome !== 'run' ||
    decision.path !== plan.path ||
    canonicalJson(decision.groups) !== canonicalJson(plan.groups) ||
    canonicalJson(decision.obligations) !== canonicalJson(plan.obligations) ||
    (plan.schemaVersion === 2 && (!runPart || !matchesParts(plan, original, basePlan, partRules)))
  )
    throw new CliRefusal('plan_unreadable', 'the queue plan differs from the authorized selection');
  await installChain(target, plan, configuration, records, contract);

  // A split replaces the original steps. The scaffold must name the execution plan G rebuilds.
  const binding =
    plan.schemaVersion === 2 && plan.parts.length > 1
      ? { ...plan.binding, basePlan: plan.executionPlan }
      : plan.binding;
  let environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  if (plan.schemaVersion === 2) {
    environment = suiteEnvironment(host.home, environment, plan.parts);
    checkPartTools(part!, environment);
  }
  const profile: Profile = { environment, tools: input.tools };
  const profileDigest = environmentProfileDigest(environment, input.tools);
  if (plan.schemaVersion === 2 && profileDigest !== binding.profile)
    throw new CliRefusal('environment_mismatch', 'the step environment differs from the plan');
  for (const folder of [places.evidence, places.journal, places.results])
    mkdirSync(folder, { recursive: true });

  // The manifest, written whatever happens below: G binds what V did, or that it did not.
  let inventory: CiCaseInventory = { total: 0, kinds: [], groups: [] };
  let approvalDigest = '0'.repeat(64);
  const evidence = new Map<string, Uint8Array>();
  const run = { id: plan.run.id, attempt: input.attempt };
  const write = (green: string | null, steps: CiPartStep[] = [], complete = false) => {
    const manifest: CiVerifyRun = {
      ...(plan.schemaVersion === 2
        ? {
            schemaVersion: 2 as const,
            manifest: digest,
            steps,
            complete,
            part: {
              index: part!.index,
              count: plan.parts.length,
              files: part!.files,
              tools: part!.tools,
              host: part!.host,
            },
          }
        : { schemaVersion: 1 as const }),
      kind: 'ci-verify-run',
      repository: plan.repository,
      run,
      workflow: plan.workflow,
      subject: plan.subject,
      pin: plan.pin,
      plan: {
        basePlan: binding.basePlan,
        serverApproval: approvalDigest,
        confirmation: plan.confirmation,
        contract: plan.binding.contract,
        profile: plan.binding.profile,
      },
      obligations: part?.obligations ?? plan.obligations,
      inventory,
      green,
      records: [...evidence.keys()].sort(),
    };
    if (plan.schemaVersion === 2) parseCiRecord(canonicalJson(manifest), 'ci-verify-run');
    mkdirSync(join(input.out, 'evidence'), { recursive: true });
    writeFileSync(join(input.out, 'manifest.json'), canonicalJson(manifest), { flag: 'wx' });
    for (const [digest, bytes] of evidence)
      writeFileSync(join(input.out, 'evidence', digest), bytes, { flag: 'wx' });
  };

  const partOutput = () =>
    part === null
      ? {}
      : { part: part.index, manifest: sha256(readFileSync(join(input.out, 'manifest.json'))) };
  const stopped = (reason: string) => {
    write(null);
    return line(EXIT.domainBlocked, { outcome: 'failed', reason, ...partOutput() });
  };

  try {
    // Count the cases in V's checkout: this runs candidate code.
    using reports = verificationReports();
    let planned = await planCandidate({
      queueRepository: plan.repository,
      reportRoot: reports.open(places.root),
      host,
      candidate: target,
      base: plan.subject.base,
      contract,
      profile,
      profileDigest,
      places,
    });
    if (recordDigest(planned.basePlan) !== plan.binding.basePlan) return stopped('plan_mismatch');
    if (plan.schemaVersion === 2) planned = forExecution(planned, basePlan);
    const answer = await countInventory(host, planned, profile, places);
    const count = countCases(planned.basePlan, answer);
    if (count.outcome !== 'counted') return stopped('case_count_failed');
    inventory = count.inventory;
    const scaffold = planScaffold({ binding, basePlan, inventory });
    if (confirmation) {
      const approval = serverApproval(confirmation, scaffold, {
        head: plan.subject.head,
        plannedAt: plan.plannedAt,
      });
      approvalDigest = recordDigest(approval);
      await storeApproval(
        { ...target, ref: configuration.settings.git.approvalRef },
        { contract, basePlan, scaffold, approval },
      );
    } else {
      // Every step runs. Bind the receipt directly to the scaffold reconstructed by G.
      approvalDigest = recordDigest(scaffold);
    }
    const request: QueueRunRequest = {
      queueRepository: plan.repository,
      places,
      repository: input.repository,
      git: input.git,
      base: plan.subject.base,
      contract,
      tools: input.tools,
      approval: approvalDigest,
      ...(confirmation === null ? { fullSelection: true as const } : {}),
    };
    if (plan.schemaVersion === 2) {
      const result = await runPart!(request, {
        plan,
        index: part!.index,
        run: partRunId(digest, run),
        planned,
        profile,
        inventory: answer,
      });
      const steps = partSteps(result.execution);
      const store = localEvidenceStore(places.evidence);
      const take = async (id: string) => {
        const bytes = await store.get(id);
        if (bytes === null || sha256(bytes) !== id)
          throw new CliRefusal('evidence_missing', 'a record of the part is missing');
        evidence.set(id, bytes);
        return exactUtf8.decode(bytes);
      };
      if (result.green) await take(result.green);
      for (const entry of steps) {
        const step = parseVerifyRecord(await take(entry.record), 'step-record');
        if (step.receipt) await take(step.receipt.dispatch);
      }
      const complete =
        result.execution?.outcome === 'executed' &&
        result.execution.verdict === 'passed' &&
        (plan.parts.length > 1 || result.green !== null);
      write(result.green, steps, complete);
      return line(complete ? EXIT.passed : EXIT.domainBlocked, {
        outcome: complete ? 'ran' : 'failed',
        ...partOutput(),
        green: result.green,
        reason: result.reason,
      });
    }
    const ran = await runVerify(host, request);
    const green = typeof ran.line?.['green'] === 'string' ? (ran.line['green'] as string) : null;
    if (green === null) {
      write(null);
      const answer = ran.line ?? {};
      return line(EXIT.domainBlocked, {
        outcome: 'failed',
        reason: 'run_not_green',
        run: {
          exit: ran.exit,
          outcome: answer['outcome'] ?? null,
          stage: answer['stage'] ?? null,
          reason: answer['reason'] ?? null,
          // Where the run stopped and why its admission or execution refused, for the job's log.
          stopped: answer['stopped'] ?? null,
          admission: answer['admission'] ?? null,
          // How the plan's project tools bound to the launchers installed here (row M7.6n).
          launchers: answer['launchers'] ?? null,
        },
      });
    }
    // The green record, its step records and their dispatches, from the evidence store.
    const store = localEvidenceStore(places.evidence);
    const take = async (digest: string) => {
      const bytes = await store.get(digest);
      if (bytes === null)
        throw new CliRefusal('evidence_missing', 'a record of the run is not stored');
      evidence.set(digest, bytes);
      return exactUtf8.decode(bytes);
    };
    const greenRecord = parseVerifyRecord(await take(green), 'green-record');
    for (const entry of greenRecord.steps) {
      const step = parseVerifyRecord(await take(entry.record), 'step-record');
      if (step.receipt !== null) await take(step.receipt.dispatch);
    }
    write(green);
    return line(EXIT.passed, { outcome: 'ran', green, serverApproval: approvalDigest });
  } catch (error) {
    if (error instanceof PlanStopped) return stopped(error.stop);
    throw error;
  }
}
