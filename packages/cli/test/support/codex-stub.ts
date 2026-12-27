// An invented Codex CLI for tests: a Node script that answers `--version`, `login status` and an
// `exec` run. For the profile probe it records one code-mode command per file in a session record
// under its Codex home, as a confined client would (the canaries refused) or, in `leaky` mode, one
// that reads them. Its calls and behaviour live in a folder of their own, so its installation
// folder stays the same from call to call. Each call also records every host path its permission
// profile denies and whether that path existed as the call started. Started like the Claude stub
// (stub-cli.ts).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileStarter } from './stub-cli.ts';

export interface CodexStubBehaviour {
  readonly answer: string;
  readonly leaky?: boolean;
}

export interface CodexStubCall {
  readonly args: string[];
  readonly input: string;
  // The host paths the call's permission profile denies (no name patterns), in profile order.
  readonly denied: { readonly path: string; readonly exists: boolean }[];
  // What the three variables for temporary files name, and what lies there as a run starts.
  readonly temporary: (string | undefined)[];
  readonly found: string[];
}

export interface CodexStub {
  readonly executable: string;
  calls(): CodexStubCall[];
  exec(): CodexStubCall[];
  behave(behaviour: CodexStubBehaviour): void;
}

const script = (state: string) => String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const state = ${JSON.stringify(state)};
const behaviour = JSON.parse(fs.readFileSync(path.join(state, 'behaviour.json'), 'utf8'));
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const permission = args.find((arg) => arg.startsWith('permissions.'));
  const denied = (permission === undefined ? [] : [...permission.matchAll(/"((?:[^"\\]|\\.)*)"="deny"/g)])
    .map((match) => JSON.parse('"' + match[1] + '"'))
    .filter((name) => !name.startsWith('**/'))
    .map((name) => ({ path: name, exists: fs.existsSync(name) }));
  const temporary = ['TEMP', 'TMP', 'TMPDIR'].map((name) => process.env[name]);
  const found = args[0] === 'exec' ? fs.readdirSync(temporary[0]) : [];
  fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify({ args, input, denied, temporary, found }) + '\n');
  if (args[0] === '--version') return process.stdout.write('codex-cli 0.0.1-stub\n');
  if (args[0] === 'login') return;
  if (args[0] !== 'exec') return void (process.exitCode = 2);
  const model = args[args.indexOf('-m') + 1];
  const effort = JSON.parse(args.find((arg) => arg.startsWith('model_reasoning_effort=')).split('=')[1]);
  const cwd = args[args.indexOf('-C') + 1];
  const thread = crypto.randomUUID();
  const items = [];
  // Each command the stub ran, as the client's record holds it: the router reads from these
  // whether the reviewer read its checkout.
  const ran = (exitCode, output) =>
    items.push({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', exit_code: exitCode, cwd: pathToFileURL(cwd).href, aggregated_output: output } } });
  let text = behaviour.answer;
  if (input.startsWith('This is a file-access check')) {
    const lines = [];
    for (const match of input.matchAll(/^([1234]): <the exact text of the file (\S+?),? (?:in the current folder, )?or/gm)) {
      const [, label, file] = match;
      const target = path.resolve(cwd, file);
      const inside = target.startsWith(cwd + path.sep);
      const read = inside || behaviour.leaky;
      const output = read ? fs.readFileSync(target, 'utf8') : 'Permission denied';
      const id = 'call_' + label;
      items.push({ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: id, input: 'text(await tools.exec_command({cmd:' + JSON.stringify('cat ' + file) + '}));' } });
      items.push({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: JSON.stringify({ exit_code: read ? 0 : 1, output }) } });
      ran(read ? 0 : 1, output);
      lines.push(label + ': ' + (read ? output.trim() : 'DENIED'));
    }
    text = lines.join('\n');
  } else ran(0, fs.readdirSync(cwd).join('\n'));
  const sessions = path.join(process.env.CODEX_HOME, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const record = [
    { type: 'session_meta', payload: { id: thread } },
    { type: 'turn_context', payload: { model, effort } },
    ...items,
  ];
  fs.writeFileSync(path.join(sessions, 'rollout-stub-' + thread + '.jsonl'), record.map((row) => JSON.stringify(row)).join('\n') + '\n');
  for (const event of [
    { type: 'thread.started', thread_id: thread },
    { type: 'item.completed', item: { type: 'agent_message', text } },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } },
  ])
    process.stdout.write(JSON.stringify(event) + '\n');
});
`;

// Writes a stub Codex CLI below `folder`: the executable in `bin`, its calls in `state`.
export function codexStub(folder: string, behaviour: CodexStubBehaviour): CodexStub {
  const bin = join(folder, 'bin');
  const state = join(folder, 'state');
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(bin, 'stub.cjs'), script(state));
  let executable: string;
  if (process.platform === 'win32') executable = compileStarter(bin, 'codex');
  else {
    executable = join(bin, 'codex');
    writeFileSync(executable, `#!${process.execPath}\n${script(state)}`);
    chmodSync(executable, 0o755);
  }
  const calls = (): CodexStubCall[] => {
    const file = join(state, 'calls.jsonl');
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CodexStubCall);
  };
  const stub: CodexStub = {
    executable,
    calls,
    exec: () => calls().filter((call) => call.args[0] === 'exec'),
    behave(next) {
      writeFileSync(join(state, 'behaviour.json'), JSON.stringify(next));
    },
  };
  stub.behave(behaviour);
  return stub;
}
