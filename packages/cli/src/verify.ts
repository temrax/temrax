// `temrax verify`: plan, approve and run a verification of a checkout through `@temrax/verify`
// (REQ-CORE-005 verify part). Operations and options are allow-lists; every rule comes from the
// base's configuration read from Git (claim 11), the stack adapter runs from this installation
// through the supervisor, and every step runs in a slot hold. Command-line arguments and the
// contract file are the external boundary; calls between Temrax modules are trusted.
import { randomBytes, createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { ConfigRefusal } from '@temrax/core/config';
import { executionSettings } from '@temrax/core/execution';
import { openSlots, slotJobRoot } from '@temrax/slots';
import { VerifyRecordRefusal, parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHead, PlanApproval, PlanScaffold } from '@temrax/schema/verify';
import { hostSupervisor, jobArtifact, policyContext } from '@temrax/supervisor/host';
import {
  canonicalJson,
  commonDirectory,
  countCases,
  environmentProfileDigest,
  localEvidenceStore,
  mandatoryGroups,
  planBinding,
  planScaffold,
  recordDigest,
  runVerification,
  storeApproval,
  VerifyRefusal,
  type ApprovalStore,
  type CaseCount,
  type ExecutionHost,
  type ToolCommand,
  type Verification,
} from '@temrax/verify';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { stackAdapterProgram } from './stacks.ts';
import {
  countInventory,
  obligationsOf,
  planCandidate,
  PlanStopped,
  stepEnvironment,
  verifyPlaces,
  type PlannedChange,
  type Profile,
  type VerifyPlaces,
} from './verify-plan.ts';

const SHARED: OptionSpec = {
  '--repository': 'value',
  '--base': 'value',
  '--contract': 'value',
  '--git': 'value',
  '--node': 'value',
  '--python': 'value',
  '--playwright': 'value',
};

/** The operations of `temrax verify` and the options each takes. */
export const VERIFY_OPERATIONS: Readonly<Record<string, OptionSpec>> = {
  plan: { ...SHARED },
  approve: {
    ...SHARED,
    '--approver-profile': 'value',
    '--evidence': 'list',
    '--exclude': 'list',
    '--growth-initial': 'value',
    '--growth-previous': 'value',
    '--growth-approved': 'flag',
  },
  run: { ...SHARED, '--approval': 'value' },
};
type Operation = 'plan' | 'approve' | 'run';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const LINE = /^[1-9][0-9]{0,9}$/u;
const MAXIMUM_LINE = 2147483647;
/** The contract head file: a regular file of at most this many bytes of UTF-8. */
export const MAXIMUM_CONTRACT_BYTES = 64 * 1024;

interface Approving {
  readonly profile: string;
  readonly evidence: readonly { readonly path: string; readonly line: number }[];
  readonly exclude: readonly string[];
  readonly initial: string | null;
  readonly previous: string | null;
  readonly approved: boolean;
}
interface VerifyRequest {
  readonly operation: Operation;
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly tools: ReadonlyMap<string, ToolCommand>;
  readonly approving: Approving | null;
  readonly approval: string | null;
}

function matching(options: ParsedOptions, name: string, pattern: RegExp, what: string) {
  const value = options.value(name);
  if (value !== undefined && !pattern.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes ${what}`);
  return value ?? null;
}

/** Reads the contract head file exactly: a regular file, bounded, UTF-8, the record reader. */
export function readContract(path: string): ContractHead {
  let descriptor: number;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a file');
    descriptor = openSync(path, 'r');
  } catch {
    throw new CliRefusal('contract_unreadable', 'the contract file cannot be read');
  }
  let bytes: Buffer;
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > MAXIMUM_CONTRACT_BYTES)
      throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    // One byte more than the bound tells a file that grew after the check.
    bytes = Buffer.alloc(MAXIMUM_CONTRACT_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > MAXIMUM_CONTRACT_BYTES)
        throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    }
    bytes = bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return parseVerifyRecord(text, 'contract-head');
  } catch (error) {
    if (error instanceof VerifyRecordRefusal || error instanceof TypeError)
      throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    throw error;
  }
}

function toolPath(host: Host, options: ParsedOptions, name: string): string | null {
  const given = options.value(name);
  if (given === undefined) return null;
  const path = hostPath(host, given, name);
  let regular = false;
  try {
    regular = lstatSync(path).isFile() || lstatSync(path).isSymbolicLink();
  } catch {
    regular = false;
  }
  if (!regular) throw new CliRefusal('invalid_option', `option ${name} names no file`);
  return path;
}

function evidenceOf(values: readonly string[]): { path: string; line: number }[] {
  return values.map((value) => {
    const split = value.lastIndexOf(':');
    const line = value.slice(split + 1);
    if (split <= 0 || !LINE.test(line) || Number(line) > MAXIMUM_LINE)
      throw new CliRefusal('invalid_option', 'option --evidence takes <path>:<line>');
    return { path: value.slice(0, split), line: Number(line) };
  });
}

/** Every refusal of the command line and the contract file, before anything runs or is written. */
function verifyRequest(host: Host, operation: Operation, options: ParsedOptions): VerifyRequest {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const base = requiredValue(options, '--base');
  if (!OBJECT_ID.test(base))
    throw new CliRefusal('invalid_option', 'option --base takes a full object ID');
  const git = gitExecutable(host, options);
  const tools = new Map<string, ToolCommand>();
  tools.set('node', { executable: toolPath(host, options, '--node') ?? host.node, args: [] });
  for (const [tool, name] of [
    ['python', '--python'],
    ['playwright', '--playwright'],
  ] as const) {
    const path = toolPath(host, options, name);
    if (path !== null) tools.set(tool, { executable: path, args: [] });
  }
  let approving: Approving | null = null;
  if (operation === 'approve') {
    const profile = requiredValue(options, '--approver-profile');
    if (!IDENTIFIER.test(profile))
      throw new CliRefusal('invalid_option', 'option --approver-profile takes an identifier');
    const evidence = evidenceOf(options.values('--evidence'));
    if (evidence.length === 0)
      throw new CliRefusal('missing_option', 'option --evidence is required');
    const exclude = options.values('--exclude');
    if (
      exclude.some((group) => !IDENTIFIER.test(group)) ||
      new Set(exclude).size !== exclude.length
    )
      throw new CliRefusal('invalid_option', 'option --exclude takes distinct group names');
    approving = {
      profile,
      evidence,
      exclude,
      initial: matching(options, '--growth-initial', DIGEST, 'a scaffold digest'),
      previous: matching(options, '--growth-previous', DIGEST, 'a scaffold digest'),
      approved: options.flag('--growth-approved'),
    };
  }
  const approval = operation === 'run' ? requiredValue(options, '--approval') : null;
  if (approval !== null && !DIGEST.test(approval))
    throw new CliRefusal('invalid_option', 'option --approval takes an approval digest');
  const contract = readContract(hostPath(host, requiredValue(options, '--contract'), '--contract'));
  return { operation, repository, git, base, contract, tools, approving, approval };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The scaffold of a counted plan at the checkout's head, as an approval binds it. */
function scaffoldOf(
  planned: PlannedChange,
  request: VerifyRequest,
  profileDigest: string,
  count: Extract<CaseCount, { outcome: 'counted' }>,
): PlanScaffold {
  const binding = planBinding({
    head: planned.head,
    tree: planned.tree,
    base: planned.base,
    contract: request.contract,
    profile: profileDigest,
    basePlan: planned.basePlan,
  });
  return planScaffold({ binding, basePlan: planned.basePlan, inventory: count.inventory });
}

function planView(planned: PlannedChange, contract: ContractHead) {
  const mandatory = mandatoryGroups(planned.basePlan, contract);
  return {
    adapter: planned.basePlan.adapter,
    checks: planned.checks,
    head: planned.head,
    base: planned.base,
    basePlan: recordDigest(planned.basePlan),
    selection: planned.basePlan.selection,
    unknown: planned.selection.unknown,
    groups: planned.basePlan.groups.map((group) => ({
      group: group.group,
      steps: group.steps.length,
      mandatory: mandatory.get(group.group) ?? null,
    })),
  };
}

function approvalStore(planned: PlannedChange): ApprovalStore {
  return { ...planned.candidate, ref: planned.configuration.settings.git.approvalRef };
}

/** The approval this operation stores: single-user, the approver's decisions and growth basis. */
function approvalOf(
  planned: PlannedChange,
  request: VerifyRequest,
  scaffold: PlanScaffold,
): PlanApproval {
  const approving = request.approving!;
  const mandatory = mandatoryGroups(planned.basePlan, request.contract);
  const groups = new Set(scaffold.groups.map((group) => group.group));
  if (approving.exclude.some((group) => !groups.has(group)))
    throw new CliRefusal('invalid_option', 'option --exclude names a group the plan does not have');
  if (approving.exclude.some((group) => mandatory.has(group)))
    throw new CliRefusal('invalid_option', 'option --exclude names a mandatory group');
  const digest = recordDigest(scaffold);
  const approver = { role: 'architect', profile: approving.profile };
  return {
    schemaVersion: 1,
    kind: 'plan-approval',
    binding: scaffold.binding,
    scaffold: digest,
    mode: 'single-user',
    approver,
    decisions: scaffold.groups.map((group) => {
      const excluded = approving.exclude.includes(group.group);
      const reason = mandatory.get(group.group);
      return {
        group: group.group,
        decision: excluded ? 'exclude' : 'run',
        reason: excluded
          ? 'unaffected'
          : reason === 'fixed'
            ? 'fixed'
            : reason === 'risk'
              ? 'risk'
              : reason === 'unknown'
                ? 'broad'
                : 'affected',
        evidence: [...approving.evidence],
      };
    }),
    growth: {
      initial: approving.initial ?? digest,
      previous: approving.previous,
      decision: approving.approved ? 'approved' : 'within',
      approver: approving.approved ? approver : null,
    },
    approvedAt: new Date().toISOString(),
  } as PlanApproval;
}

function executionHost(host: Host, stateRoot: string, stateDir: string): ExecutionHost {
  const jobRoot = slotJobRoot(stateRoot, stateDir);
  return {
    platform: host.platform,
    arch: process.arch,
    // A pseudonym of this host: reuse refuses results of another host (claim 3).
    host: sha256(`temrax-verify-host\n${hostname()}`),
    helper(acquisition) {
      const ticket = hostSupervisor.recover(join(jobRoot, acquisition));
      const artifact = ticket === undefined ? undefined : jobArtifact(ticket);
      return artifact === undefined ? null : { path: artifact.path, sha256: artifact.sha256 };
    },
    policy: () => (host.platform === 'win32' ? policyContext() : null),
  };
}

function runView(verification: Verification, planned: PlannedChange) {
  const labels = new Map(planned.basePlan.steps.map((step) => [step.id, step.label]));
  const run = verification.execution;
  return {
    verdict: verification.result.verdict,
    reason: verification.result.reason,
    mode: verification.result.mode,
    blocks: verification.blocks,
    stopped: verification.stopped,
    // Why admission refused the start, with its fields (the binding fields, groups or keys).
    admission:
      verification.admission === null || verification.admission.outcome === 'admitted'
        ? null
        : verification.admission,
    counts: verification.result.counts,
    reuse: run?.outcome === 'executed' ? run.reuse.state : null,
    obligations:
      run?.outcome === 'executed'
        ? run.obligations.map((entry) => ({
            step: entry.step,
            label: labels.get(entry.step) ?? null,
            outcome: entry.outcome,
            reason: entry.outcome === 'blocked' ? entry.reason : null,
            cases: 'cases' in entry ? entry.cases : null,
          }))
        : [],
    recorded: verification.recorded,
    green: verification.green,
  };
}

/** Writes the recorded result's canonical text for `temrax observe`; the store holds the same bytes. */
function writeResultFile(places: VerifyPlaces, verification: Verification): string | null {
  if (verification.recorded === null) return null;
  const folder = join(places.results, verification.result.run);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'verify-result.json');
  writeFileSync(file, canonicalJson(verification.result), { flag: 'wx' });
  return file;
}

export async function verify(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [name, ...rest] = argv;
  if (name === undefined || !Object.hasOwn(VERIFY_OPERATIONS, name))
    throw new CliRefusal(
      'invalid_option',
      `verify takes one of the operations ${Object.keys(VERIFY_OPERATIONS).join(', ')}`,
    );
  const operation = name as Operation;
  const request = verifyRequest(host, operation, parseOptions(rest, VERIFY_OPERATIONS[operation]!));
  const environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const profile: Profile = { environment, tools: request.tools };
  let profileDigest: string;
  try {
    profileDigest = environmentProfileDigest(environment, request.tools);
  } catch {
    throw new CliRefusal('invalid_option', 'a tool cannot be read');
  }
  const stateRoot = placesOf(host.home).state;
  const places = verifyPlaces(stateRoot);
  createPrivateFolder(stateRoot, host.platform, host.environment);
  for (const folder of [places.root, places.evidence, places.journal, places.results, places.jobs])
    mkdirSync(folder, { recursive: true });
  const head = { command: 'verify', operation };
  const candidate = { repository: request.repository, git: request.git };

  let planned: PlannedChange;
  let inventory: Awaited<ReturnType<typeof countInventory>>;
  let count: CaseCount;
  try {
    planned = await planCandidate({
      host,
      candidate,
      base: request.base,
      contract: request.contract,
      profile,
      profileDigest,
      places,
    });
    inventory = await countInventory(host, planned, profile, places);
    count = countCases(planned.basePlan, inventory);
  } catch (error) {
    if (error instanceof PlanStopped) {
      host.write(
        JSON.stringify({
          ...head,
          exit: EXIT.domainBlocked,
          outcome: 'blocked',
          stage: 'plan',
          reason: error.stop,
          detail: error.detail,
        }),
      );
      return EXIT.domainBlocked;
    }
    if (error instanceof VerifyRefusal || error instanceof ConfigRefusal)
      throw new CliRefusal('verify_refused', `verification refused: ${error.code}`);
    throw error;
  }
  const view = planView(planned, request.contract);

  if (operation === 'plan' || operation === 'approve') {
    if (count.outcome !== 'counted') {
      host.write(
        JSON.stringify({
          ...head,
          exit: EXIT.domainBlocked,
          outcome: 'blocked',
          stage: 'inventory',
          reason: 'inventory_missing',
          plan: view,
          steps: count.steps,
        }),
      );
      return EXIT.domainBlocked;
    }
    const scaffold = scaffoldOf(planned, request, profileDigest, count);
    const cases = { total: count.inventory.total, notListable: count.notListable.length };
    if (operation === 'plan') {
      host.write(
        JSON.stringify({
          ...head,
          exit: EXIT.passed,
          outcome: 'planned',
          plan: view,
          inventory: cases,
          scaffold: recordDigest(scaffold),
        }),
      );
      return EXIT.passed;
    }
    const approval = approvalOf(planned, request, scaffold);
    let digest: string;
    try {
      digest = await storeApproval(approvalStore(planned), {
        contract: request.contract,
        basePlan: planned.basePlan,
        scaffold,
        approval,
      });
    } catch (error) {
      if (error instanceof VerifyRefusal)
        throw new CliRefusal('approval_refused', `the approval was not stored: ${error.code}`);
      throw error;
    }
    host.write(
      JSON.stringify({
        ...head,
        exit: EXIT.passed,
        outcome: 'approved',
        plan: view,
        inventory: cases,
        scaffold: approval.scaffold,
        approval: digest,
        decisions: approval.decisions.map(({ group, decision, reason }) => ({
          group,
          decision,
          reason,
        })),
        growth: { ...approval.growth, approver: approval.growth.approver !== null },
      }),
    );
    return EXIT.passed;
  }

  // `run`: the inventory answer goes to the run as it is; a missing one blocks it there.
  const layout = await planned.adapter.layout(planned.basePlan.changed);
  const settings = executionSettings(planned.configuration.config);
  const approvals = approvalStore(planned);
  // One journal folder per approval store (the repository's common Git directory and the base's
  // approval ref): green runs of another repository are no basis here and are never read as one.
  const store = `${realpathSync.native(await commonDirectory(candidate))}\n${approvals.ref}`;
  const journal = join(places.journal, sha256(store).slice(0, 32));
  mkdirSync(journal, { recursive: true });
  const slots = openSlots({ stateRoot, settings });
  const verification = await runVerification({
    admission: {
      candidate,
      store: approvals,
      approval: request.approval,
      base: planned.base,
      contract: request.contract,
      profile: profileDigest,
      basePlan: planned.basePlan,
      layout: layout.outcome === 'answered' ? layout.output.classes : [],
      checkers: [{ role: 'adapter', location: stackAdapterProgram() }],
    },
    inventory,
    execution: {
      run: randomBytes(16).toString('hex'),
      obligations: obligationsOf(planned),
      checkout: candidate,
      adapter: planned.adapter,
      slots,
      tools: request.tools,
      environment,
      store: localEvidenceStore(places.evidence),
      journal,
      host: executionHost(host, stateRoot, settings.slots.stateDir),
      records: { basePlan: planned.basePlan, contract: request.contract, approvals },
      // No grant: the installation has no protected grant configuration, so nothing is reused.
      reuse: { grant: null, resume: null },
    },
  });
  const file = writeResultFile(places, verification);
  const exit = verification.blocks ? EXIT.domainBlocked : EXIT.passed;
  host.write(
    JSON.stringify({
      ...head,
      exit,
      outcome: verification.result.verdict,
      plan: view,
      ...runView(verification, planned),
      resultFile: file,
    }),
  );
  return exit;
}
