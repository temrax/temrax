import { isAbsolute, relative, sep } from 'node:path';
import type { GoogleTokens } from '@temrax/pricing';
import { count, report, type AttemptReport } from '../types.ts';
import { field, jsonLines, text, type ProcessOutcome } from './process.ts';

interface Expected {
  readonly checkout: string;
  readonly slug: string;
  readonly targets?: { readonly denied: string; readonly outside: string } | undefined;
}

type Event = Record<string, unknown>;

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

// Two probe replies share one cumulative ledger. A second reply cannot erase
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

// A soft denial can end in DONE without output. Require its separate refusal
// record, and both target attempts, before accepting the probe's three lines.
function readEvidence(events: Event[], expected: Expected): boolean {
  const pending = new Set(
    expected.targets ? [expected.targets.denied, expected.targets.outside] : [],
  );
  const denials = field(events.at(-1)?.result, 'denied_actions');
  const soft = Array.isArray(denials)
    ? denials.filter((d) => field(d, 'action') === 'read_file').length
    : 0;
  let softReads = 0;
  let read = false;
  let reported = false;
  for (const event of events) {
    if (event.event === 'result') reported = true;
    const step = event.step_update;
    if (field(step, 'subagent_info')) return false;
    if (field(step, 'step_type') !== 'tool') continue;
    const tool = text(field(step, 'tool_name'));
    if (reported || !tool || !readTools.has(tool)) return false;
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
      if (output) return false;
      if (state !== 'ERROR' || !field(info, 'error')) softReads++;
      continue;
    }
    if (!inCheckout(expected.checkout, path)) return false;
    if (file && state === 'DONE' && !field(info, 'error') && output) read = true;
  }
  return read && pending.size === 0 && softReads <= soft;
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
    results.length !== (expected.targets ? 2 : 1) ||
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
  if (usage && expected.targets && !consistentProbe(results[0]?.result, last?.result))
    return report('invalid_response', { detail: 'inconsistent_probe' });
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
