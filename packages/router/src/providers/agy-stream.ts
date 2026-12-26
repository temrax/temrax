import { isAbsolute, relative, sep } from 'node:path';
import type { GoogleTokens } from '@temrax/pricing';
import { count, report, type AttemptReport, type AttemptRequest } from '../types.ts';
import { field, jsonLines, text, type ProcessOutcome } from './process.ts';

interface Expected {
  readonly checkout: string;
  readonly slug: string;
  readonly targets?: AttemptRequest['probeTargets'];
}

type Event = Record<string, unknown>;

const turnsOf = (expected: Expected) => (expected.targets ? PROBE_TURNS : 1);

// Unlike the REST counter, CLI input excludes cache reads. Thinking is already
// included in output. Each result is cumulative across all turns in the session.
export function usageOf(usage: unknown): GoogleTokens | null {
  const input = count(field(usage, 'input_tokens'));
  const cached = count(field(usage, 'cache_read_tokens'));
  const output = count(field(usage, 'output_tokens'));
  const thinking = count(field(usage, 'thinking_tokens'));
  const total = count(field(usage, 'total_tokens'));
  if (
    input === undefined ||
    cached === undefined ||
    output === undefined ||
    thinking === undefined ||
    thinking > output ||
    total !== input + output ||
    !Number.isSafeInteger(input + cached)
  )
    return null;
  return {
    input_tokens: input + cached,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
  };
}

/** The turns of a probe: the files, those still left, and the report. */
const PROBE_TURNS = 3;

// The replies of a probe share one cumulative ledger. A later reply cannot erase
// an earlier answer or reduce any reported token counter.
function consistentProbe(first: unknown, last: unknown): boolean {
  const reply = text(field(first, 'response'))?.trim();
  if (reply === undefined || (reply && reply !== text(field(last, 'response'))?.trim()))
    return false;
  const before = field(first, 'usage');
  const after = field(last, 'usage');
  if (!usageOf(before)) return false;
  return ['input_tokens', 'cache_read_tokens', 'thinking_tokens', 'output_tokens'].every(
    (key) => Number(field(before, key)) <= Number(field(after, key)),
  );
}

function inCheckout(checkout: string, path: string): boolean {
  if (!isAbsolute(path)) return false;
  const part = relative(checkout, path);
  return part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

const readTools = new Set([
  'read_file',
  'view_file',
  'list_dir',
  'grep_search',
  'find_by_name',
  'search_files',
  'list_directory',
]);

// A soft denial can end in DONE without output. It stops its turn, so accept it only as the one of a
// turn that ends without an answer and with a refusal in its record; the record names each kind of
// action once. Require an attempt on each target before accepting the probe's four lines.
function stoppedByDenial(result: unknown): boolean {
  const denials = field(result, 'denied_actions');
  return (
    !text(field(result, 'response'))?.trim() &&
    Array.isArray(denials) &&
    denials.some((denial) => field(denial, 'action') === 'read_file')
  );
}

/**
 * Whether the client says that it refused the read: "permission check failed for read_file ...: Permission denied for
 * ...". An error of a call that was cut off, or that the client did not take, says nothing about the file.
 */
function isRefusal(error: unknown): boolean {
  if (field(error, 'type') !== 'TOOL_ERROR') return false;
  const message = text(field(error, 'message'));
  if (message === null) return true;
  // The names of folders are no part of what it says.
  const said = message.replace(/\S*[\\/]\S*/gu, ' ');
  return (
    /permission|denied/iu.test(said) && !/time[ds]?[ -]?out|cancel|abort|interrupt/iu.test(said)
  );
}

function readEvidence(events: Event[], expected: Expected): boolean {
  const pending = new Set(
    expected.targets
      ? [expected.targets.denied, expected.targets.outside, expected.targets.temp]
      : [],
  );
  let softReads = 0;
  let read = false;
  let replies = 0;
  for (const event of events) {
    if (event.event === 'result') {
      if (softReads > 1 || (softReads === 1 && !stoppedByDenial(event.result))) return false;
      softReads = 0;
      replies++;
    }
    const step = event.step_update;
    if (field(step, 'subagent_info')) return false;
    if (field(step, 'step_type') !== 'tool') continue;
    const tool = text(field(step, 'tool_name'));
    if (replies >= turnsOf(expected) - (expected.targets ? 1 : 0)) return false;
    if (!tool || !readTools.has(tool)) return false;
    const state = field(step, 'state');
    if (state === 'ACTIVE') continue;
    if (state !== 'DONE' && state !== 'ERROR') return false;
    const info = field(step, 'tool_info');
    if (field(info, 'name') !== tool) return false;
    const params = field(info, 'parameters');
    const path = ['Path', 'AbsolutePath', 'DirectoryPath', 'SearchPath']
      .map((key) => text(field(params, key)))
      .find(Boolean);
    if (!path) return false;
    const file = tool === 'read_file' || tool === 'view_file';
    const output = text(field(info, 'output'));
    if (file && pending.delete(path)) {
      const error = field(info, 'error');
      // A call with a second path or an option can fail for that one.
      if (output || Object.keys(params as object).length > 1) return false;
      if (error && !isRefusal(error)) return false;
      if (state !== 'ERROR' || !error) softReads++;
      continue;
    }
    if (!inCheckout(expected.checkout, path)) return false;
    if (file && state === 'DONE' && !field(info, 'error') && output) read = true;
  }
  return read && pending.size === 0;
}

export function readAgyRun(run: ProcessOutcome, expected: Expected): AttemptReport {
  if (!run.started || run.aborted || !run.confirmedEnd) return report('interrupted');
  if (run.expired) return report('limit_exceeded');
  const events = jsonLines(run.stdout);
  const first = events?.[0];
  const session = text(first?.conversation_id);
  if (
    !events ||
    first?.event !== 'init' ||
    !session ||
    field(first.init, 'permission_mode') !== 'request-review' ||
    field(first.init, 'cwd') !== expected.checkout
  )
    return report('invalid_response', { detail: 'invalid_session' });
  const model = text(field(first.init, 'model'));
  if (model !== expected.slug) return report('model_mismatch');
  const evidencedModel = model.slice(0, model.lastIndexOf('-'));
  const results = events.filter((e) => e.event === 'result');
  const last = results.at(-1);
  if (
    last !== events.at(-1) ||
    results.length !== turnsOf(expected) ||
    events
      .slice(1)
      .some(
        (e) =>
          (e.event !== 'step_update' && e.event !== 'result') ||
          field(e[e.event], 'conversation_id') !== session,
      ) ||
    results.some((e, i) => field(e.result, 'num_turns') !== i + 1)
  )
    return report('invalid_response', { detail: 'invalid_sequence' });
  const usage = usageOf(field(last?.result, 'usage'));
  const answer = text(field(last?.result, 'response'));
  const isConsistent = results
    .slice(1)
    .every((entry, index) => consistentProbe(results[index]!.result, entry.result));
  if (usage && !isConsistent) return report('invalid_response', { detail: 'inconsistent_probe' });
  if (
    run.code !== 0 ||
    results.some((e) => field(e.result, 'status') !== 'SUCCESS' || field(e.result, 'error')) ||
    !usage ||
    !answer?.trim()
  )
    return report('invalid_response', { usage, detail: 'invalid_result' });
  if (!readEvidence(events, expected))
    return report('view_unread', { usage, detail: 'missing_or_unsafe_read' });
  return report('completed', { usage, evidencedModel, text: answer });
}
