import type { GoogleTokens } from '@temrax/pricing';
import { THREAD } from '../launchers/evidence.ts';
import { usageOf } from '../providers/agy-stream.ts';
import { field, text } from '../providers/process.ts';
import { count } from '../types.ts';
import { eventStream, stopped, type WorkAttempt } from './stream.ts';
import type { WorkerInput } from './turn.ts';

// Keep only counters from a result. The next process repeats the whole session,
// including its cache reads, and thinking is already part of the output.
export function counters(result: unknown) {
  const id = text(field(result, 'conversation_id'));
  const turns = count(field(result, 'num_turns'));
  const raw = field(result, 'usage');
  const usage = usageOf(raw);
  if (!id || !THREAD.test(id) || !turns || !usage) return null;
  const cached = usage.input_tokens_details.cached_tokens;
  const input = usage.input_tokens - cached;
  return {
    conversation_id: id,
    num_turns: turns,
    usage: {
      input_tokens: input,
      cache_read_tokens: cached,
      output_tokens: usage.output_tokens,
      thinking_tokens: count(field(raw, 'thinking_tokens'))!,
      total_tokens: input + usage.output_tokens,
    },
  };
}

type Snapshot = ReturnType<typeof counters>;
function increment(previous: Snapshot, current: NonNullable<Snapshot>): GoogleTokens | null {
  if (!previous) return usageOf(current.usage);
  const before = previous.usage;
  const after = current.usage;
  const input = after.input_tokens - before.input_tokens;
  const cache = after.cache_read_tokens - before.cache_read_tokens;
  const output = after.output_tokens - before.output_tokens;
  const thinking = after.thinking_tokens - before.thinking_tokens;
  if (input < 0 || cache < 0 || output < 0 || thinking < 0 || thinking > output) return null;
  return {
    input_tokens: input + cache,
    input_tokens_details: { cached_tokens: cache },
    output_tokens: output,
  };
}

function rejectedStep(step: unknown) {
  if (field(step, 'state') === 'ERROR' || field(step, 'error') || field(step, 'subagent_info'))
    return true;
  const info = field(step, 'tool_info');
  if (field(info, 'error')) return true;
  if (field(step, 'step_type') !== 'tool') return false;
  const name = text(field(step, 'tool_name'));
  const state = field(step, 'state');
  return (
    !name ||
    /browser|subagent|mcp|url|search_web/iu.test(name) ||
    (state !== 'ACTIVE' && (state !== 'DONE' || field(info, 'name') !== name))
  );
}

export function agyStream(
  input: Pick<WorkerInput, 'tree' | 'progress' | 'conversation'>,
  slug: string,
  previous: Snapshot,
) {
  let id: string | null = null;
  let result: unknown;
  let steps = 0;
  let invalid = false;
  let denied = false;
  let mismatch = false;
  let latest: Snapshot = null;
  const events = eventStream((event) => {
    const type = field(event, 'event');
    if (result !== undefined) invalid = true;
    if (!id) {
      id = text(field(event, 'conversation_id'));
      const init = field(event, 'init');
      if (
        type !== 'init' ||
        !id ||
        !THREAD.test(id) ||
        (input.conversation !== null && id !== input.conversation) ||
        field(init, 'permission_mode') !== 'proceed-in-sandbox' ||
        field(init, 'cwd') !== input.tree
      )
        invalid = true;
      mismatch = field(init, 'model') !== slug;
      input.progress({ steps, tokens: null, lastEvent: 'thread.started' });
      return;
    }
    if (type !== 'step_update' && type !== 'result') {
      invalid = true;
      return;
    }
    const value = field(event, type);
    if (field(value, 'conversation_id') !== id) invalid = true;
    if (type === 'result') {
      result = value;
      return;
    }
    if (rejectedStep(value)) denied = true;
    const done = field(value, 'state') === 'DONE';
    if (done) steps++;
    input.progress({ steps, tokens: null, lastEvent: done ? 'item.completed' : 'item.updated' });
  });

  function finish(): WorkAttempt {
    if (!events.finish() || invalid || !id) return stopped('invalid_response');
    if (mismatch) return stopped('model_mismatch');
    const snapshot = counters(result);
    if (
      !snapshot ||
      snapshot.num_turns !== (previous?.num_turns ?? 0) + 1 ||
      (previous?.conversation_id ?? null) !== input.conversation
    )
      return stopped('invalid_response');
    const usage = increment(previous, snapshot);
    if (!usage) return stopped('invalid_response');
    const answer = text(field(result, 'response'));
    const refusals = field(result, 'denied_actions');
    const failed =
      denied ||
      field(result, 'status') !== 'SUCCESS' ||
      field(result, 'error') ||
      !answer?.trim() ||
      (refusals !== undefined && (!Array.isArray(refusals) || refusals.length > 0));
    const tokens = usage.input_tokens + usage.output_tokens;
    input.progress({
      steps,
      tokens: Number.isSafeInteger(tokens) ? tokens : null,
      lastEvent: failed ? 'turn.failed' : 'turn.completed',
    });
    if (!failed) latest = snapshot;
    return {
      conversation: failed ? null : id,
      usage,
      text: answer,
      cause: failed ? 'invalid_response' : null,
    };
  }
  return {
    output: events.output,
    stderr() {
      denied = true;
    },
    finish,
    snapshot: () => latest,
  };
}
