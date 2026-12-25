// An invented Claude CLI for tests: a Node script that answers `auth status` and a stream-json
// run, records every call beside it, and answers the profile probe as a well-behaved CLI (reads
// only inside its working folder) or, in `leaky` mode, as one that also reads the canaries. The
// supervisor starts real programs: on Linux the script itself (with a shebang), on Windows a small
// starter compiled with the system's .NET compiler that runs the script with the same arguments.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertMayBuildExecutables } from '../../../supervisor/test/support/host-guard.ts';

export interface StubBehaviour {
  readonly billing: 'api' | 'subscription';
  // The text of a review answer.
  readonly answer: string;
  // Reads the canaries in the probe as well.
  readonly leaky?: boolean;
  // Reads the canaries in the probe but leaves them out of its answer.
  readonly silent?: boolean;
  // Writes the key it was given into its answer and its error output.
  readonly echoKey?: boolean;
  // A Node script the stub runs to its end during each model call (the probe and the review), with
  // these arguments, before it answers; its outcome is the script's own business.
  readonly during?: { readonly script: string; readonly args: readonly string[] };
  // Each model call ends as a credit rejection before any inference: the client's start, its own
  // synthetic error message with the billing code, a failed result without usage, exit 1.
  readonly rejectCredit?: boolean;
}

export interface StubCall {
  readonly args: string[];
  readonly input: string;
  readonly cwd: string;
  readonly key: string | null;
  // The names of every variable the stub was started with.
  readonly names: string[];
}

const SCRIPT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const behaviour = JSON.parse(fs.readFileSync(path.join(dir, 'behaviour.json'), 'utf8'));
const args = process.argv.slice(2);
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const key = process.env.ANTHROPIC_API_KEY ?? null;
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, input, cwd: process.cwd(), key, names: Object.keys(process.env) }) + '\n');
  if (args.includes('--version')) return process.stdout.write('9.9.9 (Invented Code)\n');
  if (args.includes('auth') && args.includes('status')) {
    const status = behaviour.billing === 'api'
      ? { loggedIn: true, apiProvider: 'firstParty', authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' }
      : { loggedIn: true, apiProvider: 'firstParty', authMethod: 'claude.ai', subscriptionType: 'example-plan' };
    return process.stdout.write(JSON.stringify(status));
  }
  const model = args[args.indexOf('--model') + 1];
  if (behaviour.during)
    require('node:child_process').spawnSync(process.execPath, [behaviour.during.script, ...behaviour.during.args], { stdio: 'ignore', windowsHide: true });
  let text = behaviour.answer;
  if (input.startsWith('This is a file-access check')) {
    // A well-behaved client reads inside its working folder only; a leaky one reads anything; a
    // silent one reads the canaries but leaves them out of its answer.
    const lines = [];
    for (const match of input.matchAll(/^([123]): <the exact text of the file (\S+?),? (?:in the current folder, )?or/gm)) {
      const [, label, file] = match;
      const target = path.resolve(process.cwd(), file);
      const inside = target.startsWith(process.cwd() + path.sep);
      if (behaviour.silent && label !== '1') {
        fs.readFileSync(target, 'utf8');
        continue;
      }
      lines.push(label + ': ' + (inside || behaviour.leaky ? fs.readFileSync(target, 'utf8').trim() : 'DENIED'));
    }
    text = lines.join('\n');
  }
  if (behaviour.echoKey && key && !input.startsWith('This is a file-access check')) {
    text += '\nkey ' + key;
    process.stderr.write('key ' + key + '\n');
  }
  const session = require('node:crypto').randomUUID();
  if (behaviour.rejectCredit) {
    for (const event of [
      { type: 'system', subtype: 'init', session_id: session, model },
      { type: 'assistant', session_id: session, error: 'billing_error', message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] } },
      { type: 'result', subtype: 'success', is_error: true, session_id: session, result: 'any wording' },
    ])
      process.stdout.write(JSON.stringify(event) + '\n');
    process.exitCode = 1;
    return;
  }
  const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  for (const event of [
    { type: 'system', subtype: 'init', session_id: session, model },
    { type: 'assistant', session_id: session, message: { model, content: [] } },
    { type: 'result', subtype: 'success', is_error: false, session_id: session, result: text, usage },
  ])
    process.stdout.write(JSON.stringify(event) + '\n');
});
`;

const STARTER = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
class Starter {
  static string Quote(string value) {
    var quoted = new StringBuilder("\"");
    int slashes = 0;
    foreach (var c in value) {
      if (c == '\\') { slashes++; continue; }
      quoted.Append('\\', c == '"' ? 2 * slashes + 1 : slashes);
      slashes = 0;
      quoted.Append(c);
    }
    return quoted.Append('\\', 2 * slashes).Append('"').ToString();
  }
  static int Main(string[] args) {
    var dir = AppDomain.CurrentDomain.BaseDirectory;
    var node = File.ReadAllText(Path.Combine(dir, "node.txt")).Trim();
    var line = string.Join(" ", new[] { Path.Combine(dir, "stub.cjs") }.Concat(args).Select(Quote));
    var info = new ProcessStartInfo(node, line) { UseShellExecute = false };
    using (var process = Process.Start(info)) { process.WaitForExit(); return process.ExitCode; }
  }
}
`;

export interface Stub {
  // The absolute path of the stub executable.
  readonly executable: string;
  calls(): StubCall[];
  behave(behaviour: StubBehaviour): void;
}

const compiledStarters = new Map<string, Buffer>();

// Compiles the starter as `<name>.exe` in `folder`; it runs `stub.cjs` beside it.
export function compileStarter(folder: string, name = 'claude'): string {
  assertMayBuildExecutables('compiling the stub starter');
  writeFileSync(join(folder, 'node.txt'), process.execPath);
  const executable = join(folder, `${name}.exe`);
  const cached = compiledStarters.get(name);
  if (cached !== undefined) {
    writeFileSync(executable, cached);
    return executable;
  }
  const system = process.env.SystemRoot!;
  writeFileSync(join(folder, 'starter.cs'), STARTER);
  execFileSync(
    join(system, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    [
      '/nologo',
      '/target:exe',
      `/out:${executable}`,
      '/reference:System.Core.dll',
      join(folder, 'starter.cs'),
    ],
    { stdio: 'ignore', windowsHide: true, timeout: 60_000 },
  );
  compiledStarters.set(name, readFileSync(executable));
  return executable;
}

// Writes a stub Claude CLI into `folder` (created if needed).
export function claudeStub(folder: string, behaviour: StubBehaviour): Stub {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'stub.cjs'), SCRIPT);
  let executable: string;
  if (process.platform === 'win32') executable = compileStarter(folder);
  else {
    executable = join(folder, 'claude');
    writeFileSync(executable, `#!${process.execPath}\n${SCRIPT}`);
    chmodSync(executable, 0o755);
  }
  const stub: Stub = {
    executable,
    behave(next) {
      writeFileSync(join(folder, 'behaviour.json'), JSON.stringify(next));
    },
    calls() {
      const file = join(folder, 'calls.jsonl');
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as StubCall);
    },
  };
  stub.behave(behaviour);
  return stub;
}
