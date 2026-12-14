// P's pinned tool writes the plan. Only the bounded matrix below enters Actions.
// V checks the downloaded bytes and installation results before it installs Q.
import { createHash } from 'node:crypto';
import { exactJsonOf, isRecord, parseExactJson } from './json.ts';
import { readWorkflow } from './workflow.ts';

export const DIGEST = /^[0-9a-f]{64}$/u;
const COUNT = /^[1-8]$/u;
const TOOL_NAMES = ['gitleaks', 'postgres', 'pytest', 'python'] as const;
type ToolName = (typeof TOOL_NAMES)[number];
type Tools = Partial<Record<ToolName, { version: string; digest: string }>>;
type Environment = (name: string) => string | undefined;

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function matrixEntry(value: unknown, at: number) {
  if (
    !isRecord(value) ||
    value.index !== at + 1 ||
    typeof value.files !== 'string' ||
    !DIGEST.test(value.files) ||
    !Array.isArray(value.tools)
  )
    throw new Error('invalid part of the queue plan');
  const tools: Tools = {};
  let last = -1;
  for (const tool of value.tools) {
    if (!isRecord(tool)) throw new Error('invalid part tool');
    const position = TOOL_NAMES.findIndex((name) => name === tool.name);
    if (
      position <= last ||
      typeof tool.version !== 'string' ||
      !/^\d+\.\d+(?:\.\d+)?$/u.test(tool.version) ||
      typeof tool.digest !== 'string' ||
      !(tool.name === 'python' ? /^[0-9a-f]{40}$/u : DIGEST).test(tool.digest)
    )
      throw new Error('unknown, unordered or unpinned part tool');
    last = position;
    tools[TOOL_NAMES[position]!] = { version: tool.version, digest: tool.digest };
  }
  if (!!tools.python !== !!tools.pytest) throw new Error('incomplete Python tool set');
  return { index: at + 1, files: value.files, tools };
}

export function matrixOf(bytes: Uint8Array) {
  const plan = exactJsonOf(bytes);
  if (
    !isRecord(plan) ||
    plan.kind !== 'ci-verify-plan' ||
    plan.schemaVersion !== 2 ||
    !Array.isArray(plan.parts) ||
    !COUNT.test(String(plan.parts.length))
  )
    throw new Error('expected one to eight parts in a version 2 queue plan');
  return plan.parts.map(matrixEntry);
}

// Actions requires a literal ref. Match that ref to the tool's declaration
// before P asks the platform to start any Python setup.
export function checkPythonAction(parts: ReturnType<typeof matrixOf>, workflow: Uint8Array | null) {
  const jobs = workflow && readWorkflow(workflow)?.jobs;
  const verify = isRecord(jobs) && jobs.verify;
  const steps = isRecord(verify) && verify.steps;
  const setup =
    Array.isArray(steps) && steps.find((step) => isRecord(step) && step.id === 'python');
  for (const { tools } of parts)
    if (
      tools.python &&
      (!isRecord(setup) || setup.uses !== 'actions/setup-python@' + tools.python.digest)
    )
      throw new Error('Python setup differs from the plan');
}

export interface Assignment {
  readonly digest: string;
  readonly index: number;
  readonly count: number;
  readonly tools: readonly string[];
}

export function assignmentOf(bytes: Uint8Array | null, env: Environment): Assignment {
  const digest = env('QUEUE_GATE_PLAN_DIGEST');
  if (!bytes || !digest || sha256(bytes) !== digest)
    throw new Error('V did not receive the plan P published');
  const parts = matrixOf(bytes);
  const part = parts.find((entry) => String(entry.index) === env('QUEUE_GATE_INDEX'));
  if (
    !part ||
    env('QUEUE_GATE_COUNT') !== String(parts.length) ||
    part.files !== env('QUEUE_GATE_FILES')
  )
    throw new Error('V is outside the planned matrix');
  const tools = Object.entries(part.tools).map(
    ([name, tool]) => name + '@' + tool.version + ':' + tool.digest,
  );
  if ((env('QUEUE_GATE_TOOLS') ?? '').trim().replaceAll(/ +/gu, ' ') !== tools.join(' '))
    throw new Error('installed tools differ from the assignment');
  return { digest, index: part.index, count: parts.length, tools };
}

// G still records a judgement on missing evidence. Without a complete set of
// --part-digest arguments the pinned gate refuses a version 2 plan.
export function partDigests(env: Environment): string[] {
  const count = env('QUEUE_GATE_COUNT') ?? '';
  if (env('QUEUE_GATE_RESULT') !== 'success' || !COUNT.test(count)) return [];
  const slots = parseExactJson(env('QUEUE_GATE_PARTS') || '{}');
  if (!isRecord(slots) || Object.keys(slots).length !== Number(count)) return [];
  const pairs: string[] = [];
  for (let index = 1; index <= Number(count); index++) {
    const pair = slots['part' + index];
    if (typeof pair !== 'string' || !pair.startsWith(index + ':') || !DIGEST.test(pair.slice(2)))
      return [];
    pairs.push(pair);
  }
  return pairs;
}
