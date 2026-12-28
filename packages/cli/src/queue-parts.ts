// The trusted installation supplies both the split and the suite tool policy.
import { accessSync, constants, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { FIXED_PART_MS, nodeRunner, nodePartStep, nodeTestParts } from '@temrax/runner-node';
import type { CiPartTool, CiVerifyPart, CiVerifyPlan } from '@temrax/schema/ci';
import type { BasePlan } from '@temrax/schema/verify';
import {
  blobBytes,
  canonicalJson,
  executionParts,
  fileBlob,
  partMembers,
  VerifyRefusal,
  type GitRepository,
  type Obligation,
  type PartRules,
} from '@temrax/verify';
import type { PlannedChange } from './verify-plan.ts';
import { CliRefusal } from './outcome.ts';
import { reportArguments } from './verify-reports.ts';

const gitleaks: CiPartTool = {
  name: 'gitleaks',
  version: '8.30.1',
  digest: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
};
const python: CiPartTool = {
  name: 'python',
  version: '3.14.10',
  digest: '6d4fd22b20465ccc0f7354476588e8df7c9ca0e0',
};
const pytest: CiPartTool = {
  name: 'pytest',
  version: '9.2.0',
  digest: '712dbc1b5b7a21373c566d40798d33fbed68b42862ef7dd0f68f8dc15ef814ab',
};
const postgres: CiPartTool = {
  name: 'postgres',
  version: '18.4',
  digest: '3a82e1f56c8f0f5616a11103ac3d47e632c3938698946a7ad26da0df1334744a',
};

export const partRules: PartRules = {
  step: nodePartStep,
  tools(files) {
    const tools: CiPartTool[] = [];
    const host: ('npm' | 'gh')[] = [];
    if (
      files.some(
        (file) =>
          file.startsWith('.githooks/test/') ||
          file === 'scripts/test/bootstrap-hooks.test.ts' ||
          file === 'scripts/test/checked-gh.test.ts',
      )
    )
      tools.push(gitleaks);
    if (files.includes('packages/bench/test/resources-docker.test.ts')) tools.push(postgres);
    if (
      files.some((file) =>
        [
          'packages/cli/test/stack-adapter.test.ts',
          'packages/cli/test/synthetic-suite.test.ts',
          'packages/runner-pytest/test/real-pytest.test.ts',
        ].includes(file),
      )
    )
      tools.push(pytest, python);
    if (files.includes('scripts/test/pinned-review.test.ts')) host.push('gh');
    if (files.includes('packages/core/test/packed.test.ts')) host.push('npm');
    return { tools, host };
  },
};

// The approved command caps the part. Only the worker knows how many CPUs it can use.
export function partReportArguments(
  root: string,
  obligation: Obligation,
  cores = availableParallelism(),
): readonly string[] | null {
  const { step } = obligation;
  if (nodeRunner({ root }).qualify(step).outcome !== 'qualified') return null;
  const args = reportArguments(root, obligation);
  const flag = '--test-concurrency=';
  if (!args || !args[1]?.startsWith(flag)) return null;
  const ceiling = Number(args[1].slice(flag.length));
  // Keep the existing load of three files per four cores, with one lane on small hosts.
  const lanes = Number.isSafeInteger(cores) ? Math.max(1, Math.floor((cores * 3) / 4)) : 1;
  return ['--test', flag + Math.min(ceiling, lanes), ...args.slice(2)];
}

export async function scheduleParts(
  target: GitRepository,
  basePlan: BasePlan,
  obligations: readonly string[],
) {
  const selected = basePlan.steps.filter((step) => obligations.includes(step.id));
  const files = partMembers(selected);
  let text: string | undefined;
  try {
    const blob = await fileBlob(target, basePlan.base, 'scripts/ci/linux-times.json');
    if (blob !== null) text = (await blobBytes(target, blob)).toString('utf8');
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
  }
  const fixedMs = selected.some((step) => step.fixed) ? FIXED_PART_MS : 0;
  const { lists, slowestMs } = nodeTestParts(files, text, fixedMs);
  const schedule = executionParts(basePlan, obligations, lists, partRules);
  if (schedule) return { ...schedule, slowestMs };
  const whole = executionParts(basePlan, obligations, [files], partRules);
  if (!whole) throw new CliRefusal('plan_unreadable', 'the selection is not a set of plan steps');
  return { ...whole, slowestMs: null };
}

// P and every V use the same environment. The wrapper restores the original PATH after setup.
// Only the part needing a program has to install it at that location.
export function suiteEnvironment(
  home: string,
  environment: Readonly<Record<string, string>>,
  parts: readonly CiVerifyPart[],
): Record<string, string> {
  const root = join(home, '.temrax', 'suite');
  const names = new Set(parts.flatMap((part) => part.tools.map((tool) => tool.name)));
  const bin = join(root, 'bin');
  const path = environment['PATH'];
  return {
    ...environment,
    ...(names.has('gitleaks') ? { PATH: path ? bin + delimiter + path : bin } : {}),
    ...(names.has('python') ? { TEMRAX_PYTHON: join(root, 'venv', 'bin', 'python') } : {}),
    ...(names.has('postgres')
      ? {
          TEMRAX_DOCKER_EVIDENCE: '1',
          TEMRAX_EVIDENCE_IMAGE: 'postgres:' + postgres.version + '@sha256:' + postgres.digest,
        }
      : {}),
  };
}

export interface MatrixInput {
  readonly index: string | undefined;
  readonly count: string | undefined;
  readonly digest: string | undefined;
  readonly tools: readonly string[];
}

export function assignment(
  plan: CiVerifyPlan,
  digest: string,
  input?: MatrixInput,
): CiVerifyPart | null {
  if (plan.schemaVersion === 1 && !input) return null;
  if (
    plan.schemaVersion === 2 &&
    input &&
    input.digest === digest &&
    input.count === String(plan.parts.length)
  ) {
    const part = plan.parts.find((entry) => String(entry.index) === input.index);
    if (
      part &&
      canonicalJson(input.tools) ===
        canonicalJson(part.tools.map((tool) => tool.name + '@' + tool.version + ':' + tool.digest))
    )
      return part;
  }
  throw new CliRefusal(
    'plan_unreadable',
    'the part, plan digest or installed tools differ from the plan',
  );
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return isAbsolute(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export function checkPartTools(
  part: CiVerifyPart,
  environment: Readonly<Record<string, string>>,
): void {
  const path = (environment['PATH'] ?? '').split(delimiter).filter(isAbsolute);
  const supplied = (name: string) => path.some((folder) => executable(join(folder, name)));
  const missing = part.tools.some(({ name }) => {
    switch (name) {
      case 'gitleaks':
        return !path.length || !executable(join(path[0]!, name));
      case 'postgres':
        return !supplied('docker');
      case 'python':
        return !executable(environment['TEMRAX_PYTHON']!);
      case 'pytest':
        return !executable(join(dirname(environment['TEMRAX_PYTHON']!), 'pytest'));
    }
  });
  if (missing || part.host.some((name) => !supplied(name)))
    throw new CliRefusal('tool_missing', 'a program required by this part is missing');
}

/** The original adapter supplied the static facts. Qualify each replacement with the pinned runner. */
export function forExecution(planned: PlannedChange, basePlan: BasePlan): PlannedChange {
  const facts = new Map(planned.facts);
  const runner = nodeRunner({ root: planned.candidate.repository });
  for (const step of basePlan.steps) {
    if (facts.has(step.id)) continue;
    facts.set(step.id, {
      qualification: runner.qualify(step),
      report: { path: step.outputs[0]!, stdout: false },
      listing: null,
    });
  }
  return { ...planned, basePlan, facts };
}
