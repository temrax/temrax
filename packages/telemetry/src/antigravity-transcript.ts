import { antigravityConversationPseudonym } from './session-mark.ts';
import type {
  OutsideReading,
  StructureTelemetrySource,
  TelemetryFile,
  TelemetryRecord,
} from '@temrax/core/observation';
import { eventLine, gapLine, pseudonym, type RecordFrame } from './event-line.ts';
import {
  isCountToken,
  isPlainObject,
  isUtcTimestamp,
  readJsonLines,
  TelemetryRecordRefusal,
  type JsonLine,
  type JsonRecord,
} from './record.ts';
import { isInside, OTHER } from './structure.ts';

const adapter = 'antigravity-transcript';
// Version 2 reads the model and the tokens of each answer, version 3 the turns and whether a helper
// was called.
const adapterVersion = 3;
const inputKeys = new Set([
  'step_index',
  'source',
  'type',
  'status',
  'created_at',
  'content',
  'truncated_fields',
  'media',
]);

// The closed reading of an answer. Its counters leave cached input out, as the client's stream does.
const answerKeys = new Set([
  ...['step_index', 'source', 'type', 'status', 'created_at', 'model'],
  ...['content', 'thinking', 'tool_calls', 'truncated_fields', 'error'],
  ...['input_tokens', 'cache_read_tokens', 'output_tokens'],
]);
const counterKeys = ['input_tokens', 'cache_read_tokens', 'output_tokens'] as const;
// The client writes the effort behind the model's name.
const modelName = /^(?<model>.+)-(?<effort>low|medium|high|xhigh|max)$/u;
const providers = [
  ['gemini-', 'google'],
  ['claude-', 'anthropic'],
  ['gpt-', 'openai'],
] as const;

function isInput(json: JsonRecord): boolean {
  const step = json.document;
  return (
    step.type === 'USER_INPUT' &&
    step.source === 'USER_EXPLICIT' &&
    step.status === 'DONE' &&
    isInside(step, inputKeys) &&
    (step.content === undefined || typeof step.content === 'string') &&
    (step.media === undefined || Array.isArray(step.media)) &&
    (step.truncated_fields === undefined || Array.isArray(step.truncated_fields)) &&
    isCountToken(json.numberToken(step, 'step_index'))
  );
}

const invalid = (frame: RecordFrame, place: string) =>
  gapLine(frame, place, { dimension: 'source', reason: 'invalid_record', records: 1 });

// Keep all significant digits so equivalent UTC spellings agree even below a millisecond.
function instant(at: string): string {
  const [second, digits = ''] = at.slice(0, -1).split('.');
  const fraction = digits.replace(/0+$/u, '');
  return fraction ? `${second}.${fraction}Z` : `${second}Z`;
}

function inputLine(frame: RecordFrame, step: string, at: string | null): string {
  const place = `input\n${step}`;
  if (at === null) return invalid(frame, place);
  return eventLine(
    frame,
    'time_span',
    place,
    {
      span: pseudonym('antigravity-input', frame.recordDigest, step),
      phase: 'input',
      edge: 'start',
      activity: 'work',
      waitReason: null,
    },
    at,
  );
}

/** One answer as a usage, or the gap that stands for it. `null` when a step is no answer. */
function answerOf(frame: RecordFrame, json: JsonRecord, index: number) {
  const step = json.document;
  // The client also counts its own checkpoints, without a model.
  const summary = step.type === 'CHECKPOINT' && Object.hasOwn(step, 'output_tokens');
  if (step.type !== 'PLANNER_RESPONSE' && !summary) return null;
  const known = isCountToken(json.numberToken(step, 'step_index'));
  const place = known ? `answer\n${String(step.step_index)}` : `line\n${index}`;
  const gap = (
    dimension: 'usage' | 'cost',
    reason: 'invalid_record' | 'missing_usage' | 'missing_cost',
  ) => ({ place, line: gapLine(frame, place, { dimension, reason, records: 1 }) });
  if (!known || !isInside(step, answerKeys)) return gap('usage', 'invalid_record');
  if (!counterKeys.some((key) => Object.hasOwn(step, key))) return gap('usage', 'missing_usage');
  const [input, cached, output] = counterKeys.map((key) =>
    isCountToken(json.numberToken(step, key)) ? (step[key] as number) : null,
  );
  if (input == null || cached == null || output == null || !Number.isSafeInteger(input + cached))
    return gap('usage', 'invalid_record');
  if (summary) return gap('cost', 'missing_cost');
  const name = typeof step.model === 'string' ? step.model : '';
  const { model = name, effort = null } = modelName.exec(name)?.groups ?? {};
  const provider = providers.find(([prefix]) => model.startsWith(prefix))?.[1];
  if (provider === undefined || !isUtcTimestamp(step.created_at))
    return gap('usage', 'invalid_record');
  const usage = {
    provider,
    model,
    // The file does not say how the client was signed in.
    billing: null,
    tokens: {
      input: input + cached,
      cachedInput: cached,
      cacheWrite: null,
      output,
      reasoning: null,
    },
    effort,
    contextWindow: null,
    contextTokens: input + cached,
    cacheWriteTiers: null,
  };
  return { place, line: eventLine(frame, 'usage', place, usage, step.created_at) };
}

/** What a step says about the turns: who began one, or that the model answered or went on. */
interface TurnStep {
  readonly kind: 'prompt' | 'resumed' | 'answered' | 'working';
  readonly at: string;
}

// The client itself goes on with a turn when a task in the background has ended. An answer that calls
// no tool is the last one of its turn.
function turnStepOf({ document: step }: JsonRecord): TurnStep | null {
  const at = step.created_at;
  if (!isUtcTimestamp(at)) return null;
  if (step.type === 'USER_INPUT') return { kind: 'prompt', at };
  if (step.type === 'SYSTEM_MESSAGE') return { kind: 'resumed', at };
  const calls = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
  const answered = step.type === 'PLANNER_RESPONSE' && step.status === 'DONE' && !calls;
  return { kind: answered ? 'answered' : 'working', at };
}

/**
 * The turns, from the step that began one to the last answer, and the waits from there to the next
 * prompt. A step has only the time it began, so the seconds of the last answer itself are missing. A
 * turn that was broken off ends with the last step before the next prompt, and nobody waited then.
 */
function turnLines(frame: RecordFrame, steps: ReadonlyMap<number, TurnStep | null>): string[] {
  const out: string[] = [];
  const span = (id: number, from: string, to: string | null, wait: boolean) => {
    const name = wait ? 'wait' : 'turn';
    const activity = wait
      ? ({ activity: 'wait', waitReason: 'owner' } as const)
      : ({ activity: 'work', waitReason: null } as const);
    const edge = (side: 'start' | 'end', at: string) => {
      const marker = pseudonym(`antigravity-${name}`, frame.recordDigest, String(id));
      const payload = { span: marker, edge: side, phase: 'turn', ...activity } as const;
      out.push(eventLine(frame, 'time_span', `${name}-${side}\n${id}`, payload, at));
    };
    edge('start', from);
    if (to !== null) edge('end', to);
  };
  let open: { id: number; at: string } | null = null;
  let last: TurnStep | null = null;
  for (const [id, step] of [...steps].sort(([a], [b]) => a - b)) {
    // Two copies that disagree prove neither what began here nor what ended.
    if (step === null) open = last = null;
    else if (step.kind === 'prompt' || step.kind === 'resumed') {
      if (step.kind === 'prompt') {
        if (open !== null && last !== null) span(open.id, open.at, last.at, false);
        else if (last?.kind === 'answered') span(id, last.at, step.at, true);
        open = null;
      }
      open ??= { id, at: step.at };
      last = step;
    } else {
      last = step;
      if (step.kind !== 'answered' || open === null) continue;
      span(open.id, open.at, step.at, false);
      open = null;
    }
  }
  if (open !== null) span(open.id, open.at, null, false);
  return out;
}

const callsHelper = ({ document: { tool_calls: calls } }: JsonRecord) =>
  Array.isArray(calls) &&
  calls.some((call) => isPlainObject(call) && call.name === 'invoke_subagent');

function decodeTranscript(
  record: TelemetryRecord | TelemetryFile,
  frame: RecordFrame,
  outside: OutsideReading,
) {
  const lines: string[] = [];
  // Copies share a step even after the file grows. Conflicting clocks prove no single instant.
  const inputs = new Map<string, string | null>();
  // The same holds for an answer: copies count once, and two different ones prove neither.
  const answers = new Map<string, string>();
  const turns = new Map<number, TurnStep | null>();
  // The helpers of a conversation have files of their own, which are not read.
  const helpers = new Set<number>();
  // A file that is refused in the middle reports no line of it.
  const judged: string[][] = [];
  const take = ({ json, index }: JsonLine) => {
    const step = json?.document;
    if (json !== null && isCountToken(json.numberToken(json.document, 'step_index'))) {
      const id = json.document.step_index as number;
      const turn = turnStepOf(json);
      const known = turns.get(id);
      const same = known === undefined || (known?.kind === turn?.kind && known?.at === turn?.at);
      turns.set(id, same ? turn : null);
      if (callsHelper(json)) helpers.add(id);
    }
    const answer = json === null ? null : answerOf(frame, json, index);
    if (answer !== null) {
      judged.push(isInside(json!.document, answerKeys) ? [] : [OTHER]);
      const previous = answers.get(answer.place);
      answers.set(
        answer.place,
        previous === undefined || previous === answer.line
          ? answer.line
          : gapLine(frame, answer.place, {
              dimension: 'usage',
              reason: 'invalid_record',
              records: 1,
            }),
      );
      return;
    }
    if (typeof step?.type === 'string' && step.type !== 'USER_INPUT') return;
    if (json === null || !isInput(json)) {
      // Even an unknown member name can contain text supplied by a user.
      judged.push([OTHER]);
      lines.push(invalid(frame, `line\n${index}`));
      return;
    }
    judged.push([]);
    const place = String(json.document.step_index);
    const at = json.document.created_at;
    if (!isUtcTimestamp(at)) {
      lines.push(
        gapLine(frame, `time\n${index}`, {
          dimension: 'time',
          reason: at == null ? 'missing_time' : 'invalid_record',
          records: 1,
        }),
      );
      return;
    }
    const time = instant(at);
    const previous = inputs.get(place);
    inputs.set(place, previous === undefined || previous === time ? time : null);
  };
  let incompleteTail;
  try {
    incompleteTail = readJsonLines(record, take);
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
    return [invalid(frame, 'record')];
  }
  for (const members of judged) outside(members);
  if (incompleteTail) lines.push(invalid(frame, 'tail'));
  for (const [step, at] of inputs) lines.push(inputLine(frame, step, at));
  lines.push(...answers.values(), ...turnLines(frame, turns));
  for (const step of helpers)
    lines.push(
      gapLine(frame, `helper\n${step}`, {
        dimension: 'usage',
        reason: 'missing_usage',
        records: 1,
      }),
    );
  return lines;
}

/** One conversation. Its transcript names no project. */
export function antigravityTranscriptSourceFor(conversation: string): StructureTelemetrySource {
  const session = antigravityConversationPseudonym(conversation);
  return Object.freeze<StructureTelemetrySource>({
    adapter,
    adapterVersion,
    reading: 'structure',
    decode(record, telemetry, outside) {
      const frame: RecordFrame = {
        schemaVersion: 2,
        adapter,
        adapterVersion,
        formatVersion: 'structure-1',
        clientVersion: null,
        recordDigest: session,
        telemetry,
        client: 'antigravity',
        session,
      };
      // A caller-supplied work unit would turn an unmatched start into an attribution window.
      if (!conversation || Object.keys(telemetry.context).length > 0)
        return [invalid(frame, 'binding')];
      return decodeTranscript(record, frame, outside);
    },
  });
}
