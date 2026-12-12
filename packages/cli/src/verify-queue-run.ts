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
import type { CiCaseInventory, CiVerifyPlan, CiVerifyRun } from '@temrax/schema/ci';
import { parseCiRecord } from '@temrax/schema/ci';
import type { BasePlan, ContractHead, Confirmation } from '@temrax/schema/verify';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  canonicalJson,
  chooseBasis,
  isConfirmation,
  countCases,
  environmentProfileDigest,
  growthHistory,
  HistoryRefusal,
  installCarriedChain,
  localEvidenceStore,
  planScaffold,
  recordDigest,
  readCarriedBasis,
  resolveCommit,
  serverApproval,
  storeApproval,
  type BaseConfiguration,
  type GrowthHistory,
  type History,
  type GitRepository,
  type ToolCommand,
} from '@temrax/verify';
import { mergeGovernanceSettings } from '@temrax/core/config';
import type { Host } from './host.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import {
  countInventory,
  PlanStopped,
  planCandidate,
  readBase,
  stepEnvironment,
  verifyPlaces,
  type Profile,
} from './verify-plan.ts';

/** What V asks of `verify run`: the approval stored, the obligations it covers. */
export interface QueueRunRequest {
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly tools: ReadonlyMap<string, ToolCommand>;
  readonly approval: string;
  /** The growth basis and its green runs from the history P carried (row M7.6b). */
  readonly history: GrowthHistory;
}
/** The existing `verify run` path; its answer line read back. */
export type RunVerify = (
  host: Host,
  request: QueueRunRequest,
) => Promise<{ readonly exit: ExitCode; readonly line: Record<string, unknown> | null }>;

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
function readPlan(folder: string): { plan: CiVerifyPlan; records: Map<string, string> } {
  let plan: CiVerifyPlan;
  try {
    plan = parseCiRecord(readFileSync(join(folder, 'manifest.json'), 'utf8'), 'ci-verify-plan');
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
  return { plan, records };
}

/**
 * `temrax verify queue-run`: V's whole job. `repository` is V's checkout of the group commit, `plan`
 * P's artifact folder of the same run, `out` the folder V uploads. Answers `ran` with the green
 * record's digest, or `failed`; either way the manifest is written, so G can bind what V did.
 */
export async function verifyQueueRun(
  host: Host,
  input: {
    readonly repository: string;
    readonly git: string;
    readonly planFolder: string;
    readonly out: string;
    /** V's own attempt of the run; P may have run in an earlier one. */
    readonly attempt: number;
    readonly tools: ReadonlyMap<string, ToolCommand>;
  },
  runVerify: RunVerify,
): Promise<ExitCode> {
  if (existsSync(input.out))
    throw new CliRefusal('invalid_option', 'option --out names a folder that exists');
  const { plan, records } = readPlan(input.planFolder);
  const record = <K extends 'base-plan' | 'contract-head' | 'plan-approval'>(
    digest: string,
    kind: K,
  ) => {
    const text = records.get(digest);
    if (text === undefined)
      throw new CliRefusal('plan_unreadable', `the plan does not carry ${kind}`);
    return parseVerifyRecord(text, kind);
  };
  const basePlan: BasePlan = record(plan.binding.basePlan, 'base-plan');
  const contract: ContractHead = record(plan.binding.contract, 'contract-head');
  const confirmation = record(plan.confirmation, 'plan-approval');
  // The basis P carried: the one history index among its records and the records its entries
  // name, read exactly; none means a missing basis. V chooses the basis from it as P did.
  let history: History | null = null;
  const indexes = [...records].filter(([, text]) => {
    try {
      parseVerifyRecord(text, 'history-index');
      return true;
    } catch (error) {
      if (error instanceof VerifyRecordRefusal) return false;
      throw error;
    }
  });
  if (indexes.length > 1)
    throw new CliRefusal('plan_unreadable', 'the plan carries more than one history index');
  if (indexes.length === 1)
    try {
      history = readCarriedBasis(indexes[0]![0], records);
    } catch (error) {
      if (error instanceof HistoryRefusal)
        throw new CliRefusal('plan_unreadable', 'the plan carries a basis that does not read');
      throw error;
    }
  const basis = chooseBasis(history, plan.binding.package, plan.plannedAt);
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
  if (!isConfirmation(confirmation, configuration.config))
    throw new CliRefusal('plan_unreadable', 'the plan needs a confirmation valid for the base');
  await installChain(target, plan, configuration, records, contract);

  const environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const profile: Profile = { environment, tools: input.tools };
  const profileDigest = environmentProfileDigest(environment, input.tools);
  const places = verifyPlaces(placesOf(host.home).state);
  for (const folder of [places.root, places.evidence, places.journal, places.results, places.jobs])
    mkdirSync(folder, { recursive: true });

  // The manifest, written whatever happens below: G binds what V did, or that it did not.
  let inventory: CiCaseInventory = { total: 0, kinds: [], groups: [] };
  let approvalDigest = '0'.repeat(64);
  const evidence = new Map<string, Uint8Array>();
  const write = (green: string | null) => {
    const manifest: CiVerifyRun = {
      schemaVersion: 1,
      kind: 'ci-verify-run',
      repository: plan.repository,
      run: { id: plan.run.id, attempt: input.attempt },
      workflow: plan.workflow,
      subject: plan.subject,
      pin: plan.pin,
      plan: {
        basePlan: plan.binding.basePlan,
        serverApproval: approvalDigest,
        confirmation: plan.confirmation,
        contract: plan.binding.contract,
        profile: plan.binding.profile,
      },
      obligations: plan.obligations,
      inventory,
      green,
      records: [...evidence.keys()].sort(),
    };
    mkdirSync(join(input.out, 'evidence'), { recursive: true });
    writeFileSync(join(input.out, 'manifest.json'), canonicalJson(manifest), { flag: 'wx' });
    for (const [digest, bytes] of evidence)
      writeFileSync(join(input.out, 'evidence', digest), bytes, { flag: 'wx' });
  };

  try {
    // Count the cases in V's checkout: this runs candidate code.
    const planned = await planCandidate({
      host,
      candidate: target,
      base: plan.subject.base,
      contract,
      profile,
      profileDigest,
      places,
    });
    if (recordDigest(planned.basePlan) !== plan.binding.basePlan) {
      write(null);
      return line(EXIT.domainBlocked, { outcome: 'failed', reason: 'plan_mismatch' });
    }
    const count = countCases(
      planned.basePlan,
      await countInventory(host, planned, profile, places),
    );
    if (count.outcome !== 'counted') {
      write(null);
      return line(EXIT.domainBlocked, { outcome: 'failed', reason: 'inventory_missing' });
    }
    inventory = count.inventory;
    const scaffold = planScaffold({ binding: plan.binding, basePlan, inventory });
    const approval: Confirmation = serverApproval(confirmation, scaffold, {
      head: plan.subject.head,
      plannedAt: plan.plannedAt,
      basis,
    });
    approvalDigest = recordDigest(approval);
    // The throwaway approval store of V's own checkout.
    await storeApproval(
      { ...target, ref: configuration.settings.git.approvalRef },
      { contract, basePlan, scaffold, approval },
    );
    const ran = await runVerify(host, {
      repository: input.repository,
      git: input.git,
      base: plan.subject.base,
      contract,
      tools: input.tools,
      approval: approvalDigest,
      history: growthHistory(history, basis),
    });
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
    if (error instanceof PlanStopped) {
      if (!existsSync(join(input.out, 'manifest.json'))) write(null);
      return line(EXIT.domainBlocked, { outcome: 'failed', reason: error.stop });
    }
    throw error;
  }
}
