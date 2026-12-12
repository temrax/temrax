import { TextDecoder } from 'node:util';
import type { Usage } from '@temrax/pricing';
import { THREAD } from '../launchers/evidence.ts';
import { codexUsage } from '../providers/codex-cli.ts';
import { field, text } from '../providers/process.ts';
import { eventKind, type Progress } from './files.ts';

export interface WorkAttempt {
  readonly conversation: string | null;
  readonly usage: Usage | null;
  readonly text: string | null;
  readonly reason?: 'client_error_unclassified' | 'turn_incomplete';
  readonly cause:
    | 'aborted'
    | 'deadline'
    | 'invalid_response'
    | 'model_mismatch'
    | 'end_unconfirmed'
    | 'state_missing'
    | null;
}

export function stopped(cause: NonNullable<WorkAttempt['cause']>): WorkAttempt {
  return { conversation: null, usage: null, text: null, cause };
}

// Decode only complete lines. Project events to counters before publishing progress.
// Even on a bad line, keep reading for usage and the last private answer.
export function workStream(progress: (value: Progress) => void) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let conversation: string | null = null;
  let answer: string | null = null;
  let usage: Usage | null = null;
  let completed = false;
  let clientError = false;
  let ended = false;
  let failed = false;
  let seen = 0;
  let steps = 0;
  function line(source: string) {
    if (!source.trim()) return;
    let event: unknown;
    try {
      event = JSON.parse(source);
    } catch {
      failed = true;
      return;
    }
    const type = field(event, 'type');
    if (typeof type !== 'string' || completed) failed = true;
    const lastEvent = eventKind(type);
    if (lastEvent === 'thread.started') {
      const id = text(field(event, 'thread_id'));
      if (seen !== 0 || !id || !THREAD.test(id)) failed = true;
      else conversation = id;
    }
    seen++;
    if (lastEvent === 'item.completed') {
      steps++;
      const item = field(event, 'item');
      if (field(item, 'type') === 'agent_message') answer = text(field(item, 'text'));
    }
    if (lastEvent === 'turn.completed') {
      completed = true;
      usage = codexUsage(field(event, 'usage'));
    }
    // Both exec error events carry only a message. Its wording cannot prove a failed login.
    if (lastEvent === 'error' || lastEvent === 'turn.failed') clientError = true;
    const total =
      usage?.input_tokens !== undefined && usage.output_tokens !== undefined
        ? usage.input_tokens + usage.output_tokens
        : null;
    progress({
      steps,
      tokens: total !== null && Number.isSafeInteger(total) ? total : null,
      lastEvent,
    });
  }
  function output(bytes: Buffer) {
    if (ended) return;
    try {
      pending += decoder.decode(bytes, { stream: true });
    } catch {
      failed = true;
      pending = '';
      return;
    }
    const lines = pending.split('\n');
    pending = lines.pop()!;
    for (const value of lines) line(value);
  }

  function finish(): WorkAttempt {
    ended = true;
    try {
      pending += decoder.decode();
    } catch {
      failed = true;
    }
    line(pending);
    const fields = { conversation, usage, text: answer };
    if (clientError)
      return { ...fields, cause: 'invalid_response', reason: 'client_error_unclassified' };
    if (!completed) return { ...fields, cause: 'invalid_response', reason: 'turn_incomplete' };
    return {
      ...fields,
      cause: failed || conversation === null || answer === null ? 'invalid_response' : null,
    };
  }
  return { output, finish };
}
