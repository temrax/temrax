import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeNativePath } from '@temrax/core';
import type { ModelEvidence } from '../providers/codex-cli.ts';
import type { CommandRun, ToolCall } from '../types.ts';
import { auditCommandArguments, auditScript, hasEscalationArgument } from './script-audit.ts';
import type { CommandAudit, CommandPlatform } from './script-audit.ts';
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

// A command call's audit: a code-mode script and a direct `exec_command` call count as a command
// only in a form whose one command line can be read off exactly (`script-audit.ts`); another
// command tool counts as one unless it asks to leave the sandbox. Null for a tool that runs no
// command.
function commandAudit(
  name: string,
  kind: string,
  text: string,
  platform: CommandPlatform,
): CommandAudit | null {
  if (name === 'exec') return auditScript(text, platform);
  if (name === 'exec_command') return auditCommandArguments(text, platform);
  if (!COMMAND_TOOLS.has(name) && kind !== 'local_shell_call') return null;
  return hasEscalationArgument(text)
    ? { kind: 'unaudited', reason: 'escalation' }
    : { kind: 'command', line: text };
}

// Every tool call of a session record, paired with its output by call id. The record is the
// client's complete account: its event stream leaves out a command a deny rule refused.
// `platform` is where the client ran the commands: it decides the shells a command may name.
export function sessionToolCalls(events: readonly Event[], platform: CommandPlatform): ToolCall[] {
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
      const audit = commandAudit(name, kind, text, platform);
      const exit = exitCode(output);
      calls.push(
        audit === null
          ? { tool: name, input: text, exitCode: exit, output }
          : audit.kind === 'command'
            ? { tool: 'command', input: audit.line, exitCode: exit, output }
            : {
                tool: `${name}:unaudited`,
                input: text,
                exitCode: exit,
                output,
                reason: audit.reason,
              },
      );
    }
  }
  return calls;
}

// Every command the client ran, from the record's completed command items: its exit code, the
// working folder it ran in and its output. A call of the model may run several commands (a script),
// and the record holds each of them as an item of its own, whatever the model printed of it.
export function sessionCommands(events: readonly Event[]): CommandRun[] {
  const runs: CommandRun[] = [];
  for (const { type, payload } of events) {
    if (type !== 'event_msg' || payload?.type !== 'item_completed') continue;
    const item = payload.item;
    if (item === null || typeof item !== 'object') continue;
    const fields = item as Record<string, unknown>;
    if (fields.type !== 'CommandExecution') continue;
    const code = fields.exit_code;
    runs.push({
      exitCode: typeof code === 'number' && Number.isSafeInteger(code) ? code : null,
      cwd: typeof fields.cwd === 'string' ? fields.cwd : null,
      output: typeof fields.aggregated_output === 'string' ? fields.aggregated_output : '',
    });
  }
  return runs;
}

// Every picture the client actually attached to a user turn in the session record.
export function sessionInputImages(events: readonly Event[]): number {
  let images = 0;
  for (const { type, payload } of events) {
    if (type !== 'response_item' || payload?.type !== 'message' || payload?.role !== 'user')
      continue;
    const content = payload.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (
        part !== null &&
        typeof part === 'object' &&
        (part as Record<string, unknown>).type === 'input_image' &&
        typeof (part as Record<string, unknown>).image_url === 'string' &&
        ((part as Record<string, unknown>).image_url as string).length > 0
      )
        images += 1;
    }
  }
  return images;
}

export function sessionEvidence(
  thread: string,
  records: readonly string[],
  platform: CommandPlatform,
): ModelEvidence | null {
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
      ? {
          model,
          effort,
          toolCalls: sessionToolCalls(events, platform),
          commands: sessionCommands(events),
          inputImages: sessionInputImages(events),
        }
      : null;
  } catch {
    return null;
  }
}
export async function nativeModelEvidence(
  home: string,
  thread: string,
  signal?: AbortSignal,
): Promise<ModelEvidence | null> {
  if (!THREAD.test(thread)) return null;
  const records: string[] = [];
  try {
    const walk = async (folder: string): Promise<void> => {
      if (!(await lstat(folder)).isDirectory()) throw new Error('invalid-record-directory');
      for (const bytes of await readdir(folder, { encoding: 'buffer' })) {
        // A stopped lookup reads no further; its caller has already answered the halt.
        signal?.throwIfAborted();
        const name = decodeNativePath(bytes),
          path = join(folder, name),
          entry = await lstat(path);
        if (entry.isSymbolicLink()) throw new Error('linked-record');
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && name.endsWith(thread + '.jsonl'))
          records.push(decodeNativePath(await readFile(path, { signal })));
      }
    };
    await walk(join(home, 'sessions'));
    return sessionEvidence(thread, records, process.platform === 'win32' ? 'windows' : 'posix');
  } catch {
    return null;
  }
}
