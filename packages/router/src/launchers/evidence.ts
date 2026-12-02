import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeNativePath } from '@temrax/core';
import type { ModelEvidence } from '../providers/codex-cli.ts';
import type { ToolCall } from '../types.ts';
export const THREAD = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

type Event = { type: string; payload: Record<string, unknown> };

// The client's tools that run shell commands: directly, as a script of nested commands (code
// mode), or by continuing one. Every other tool keeps its own name.
const COMMAND_TOOLS = new Set([
  'exec',
  'exec_command',
  'shell',
  'local_shell',
  'wait',
  'write_stdin',
]);

// A call's output as text: a string as it is, a list of content parts joined by line.
function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (Array.isArray(output))
    return output
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : JSON.stringify(part),
      )
      .join('\n');
  return JSON.stringify(output) ?? '';
}

// The exit code a call reports in its output: a structured `exit_code` field or an "exited with
// code" line. Null when there is none or when the call reports more than one.
function exitCode(output: string): number | null {
  const codes = new Set(
    [...output.matchAll(/"exit_code"\s*:\s*(-?\d+)|exited with code (-?\d+)/gu)].map((match) =>
      Number(match[1] ?? match[2]),
    ),
  );
  return codes.size === 1 ? [...codes][0]! : null;
}

// The one command line of a code-mode script of exactly this form, else null:
//   text(await tools.exec_command({cmd:"<JSON string>", max_output_tokens:<n>}));
// A script that does anything else (several commands, a list of paths, another tool, an escaped
// or computed name) is no single command a trace can attribute.
const SINGLE_COMMAND =
  /^\s*text\(\s*await\s+tools\.exec_command\(\s*\{\s*(?:cmd|"cmd")\s*:\s*("(?:[^"\\\r\n]|\\.)*")\s*(?:,\s*(?:max_output_tokens|"max_output_tokens"|yield_time_ms|"yield_time_ms")\s*:\s*\d+\s*)*\}\s*\)\s*\)\s*;?\s*$/u;
function singleCommand(script: string): string | null {
  const match = SINGLE_COMMAND.exec(script);
  if (!match) return null;
  try {
    const line: unknown = JSON.parse(match[1]!);
    return typeof line === 'string' ? line : null;
  } catch {
    return null;
  }
}

// The command line of a command tool's JSON arguments (`{"cmd": "..."}`), else null.
function commandArgument(text: string): string | null {
  try {
    const value: unknown = JSON.parse(text);
    const cmd =
      value && typeof value === 'object' ? (value as Record<string, unknown>).cmd : undefined;
    return typeof cmd === 'string' ? cmd : null;
  } catch {
    return null;
  }
}

// Every tool call of a session record, paired with its output by call id. The record is the
// client's complete account: its event stream leaves out a command a deny rule refused.
export function sessionToolCalls(events: readonly Event[]): ToolCall[] {
  const outputs = new Map<string, string>();
  for (const { type, payload } of events)
    if (
      type === 'response_item' &&
      typeof payload.call_id === 'string' &&
      /output$/u.test(String(payload.type))
    )
      outputs.set(payload.call_id, outputText(payload.output));
  const calls: ToolCall[] = [];
  for (const { type, payload } of events) {
    if (type !== 'response_item') continue;
    const kind = String(payload.type);
    // Every item kind of a call ends in `_call` (function, custom tool, local shell, web search).
    if (/_call$/u.test(kind)) {
      const name = typeof payload.name === 'string' ? payload.name : kind;
      const output =
        typeof payload.call_id === 'string' ? (outputs.get(payload.call_id) ?? '') : '';
      const input = payload.input ?? payload.arguments ?? payload.action ?? '';
      const text = typeof input === 'string' ? input : (JSON.stringify(input) ?? '');
      // A script or a command tool's arguments count as a command only in a form whose one command
      // line can be read off exactly; anything else is a tool the trace cannot audit.
      const line =
        name === 'exec'
          ? singleCommand(text)
          : name === 'exec_command'
            ? commandArgument(text)
            : text;
      calls.push({
        tool:
          line === null
            ? `${name}:unaudited`
            : COMMAND_TOOLS.has(name) || kind === 'local_shell_call'
              ? 'command'
              : name,
        input: line ?? text,
        exitCode: exitCode(output),
        output,
      });
    }
  }
  return calls;
}

export function sessionEvidence(thread: string, records: readonly string[]): ModelEvidence | null {
  if (!THREAD.test(thread) || records.length !== 1) return null;
  try {
    const events = records[0]!
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Event);
    const sessions = events.filter((event) => event.type === 'session_meta');
    if (sessions.length !== 1 || sessions[0]!.payload.id !== thread) return null;
    const turns = events.filter((event) => event.type === 'turn_context');
    if (!turns.length) return null;
    const models = new Set(turns.map((event) => event.payload.model));
    const efforts = new Set(
      turns.map((event) => event.payload.effort ?? event.payload.reasoning_effort ?? null),
    );
    if (models.size !== 1 || efforts.size !== 1) return null;
    const model = [...models][0],
      effort = [...efforts][0];
    return typeof model === 'string' && (effort === null || typeof effort === 'string')
      ? { model, effort, toolCalls: sessionToolCalls(events) }
      : null;
  } catch {
    return null;
  }
}
export async function nativeModelEvidence(
  home: string,
  thread: string,
): Promise<ModelEvidence | null> {
  if (!THREAD.test(thread)) return null;
  const records: string[] = [];
  try {
    const walk = async (folder: string): Promise<void> => {
      if (!(await lstat(folder)).isDirectory()) throw new Error('invalid-record-directory');
      for (const bytes of await readdir(folder, { encoding: 'buffer' })) {
        const name = decodeNativePath(bytes),
          path = join(folder, name),
          entry = await lstat(path);
        if (entry.isSymbolicLink()) throw new Error('linked-record');
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && name.endsWith(thread + '.jsonl'))
          records.push(decodeNativePath(await readFile(path)));
      }
    };
    await walk(join(home, 'sessions'));
    return sessionEvidence(thread, records);
  } catch {
    return null;
  }
}
