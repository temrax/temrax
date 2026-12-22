import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileStarter } from '../../../cli/test/support/stub-cli.ts';
import type { WorkFixture } from './work.ts';

const stub = String.raw`
const fs = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const home = process.env.CODEX_HOME;
// The command adds the form of the answer to every brief.
const input = fs.readFileSync(0, 'utf8').split('\n\n## Answer format')[0];
const call = { args, input, cwd: process.cwd(), scratch: process.env.TMPDIR, account: process.env.OPENAI_API_KEY, routed: process.env.ROUTED_BY_TEMRAX };
fs.appendFileSync(join(home, 'calls'), JSON.stringify(call) + '\n');
if (fs.existsSync(join(home, 'lookup-enabled'))) {
  const probe = require('node:child_process').spawnSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' });
  if (probe.status !== 0) process.exit(1);
  fs.appendFileSync(join(home, 'lookups'), probe.stdout.trim() + '\n');
}
if (args[0] === 'login') process.exit(fs.existsSync(join(home,'login-fails')) ? 1 : 0);
const send = (event) => console.log(JSON.stringify(event));
const id = input === 'bad thread' ? 'invalid/thread' : args.includes('resume') ? args.at(-2) : require('node:crypto').randomUUID();
send({ type: 'thread.started', thread_id: id });
send({ type: 'turn.started' });
if (input === 'client failure') {
  send({ type: 'turn.failed', error: { message: 'private login refresh failure' } });
  process.exitCode = 1;
  return;
}
fs.writeFileSync('original', input === 'stop' ? 'partial' : 'changed');
if (['AGENTS.override.md', 'agents.override.md', '.Codex/hooks.json', '.agents/x'].includes(input)) {
  fs.mkdirSync(require('node:path').dirname(input), { recursive: true });
  fs.writeFileSync(input, 'added');
}
send({ type: 'item.completed', item: { type: 'agent_message', text: 'private first message' } });
if (input === 'stop') {
  setInterval(() => {}, 1000);
} else {
  if (input !== 'bad thread') {
    fs.mkdirSync(join(home, 'sessions'), { recursive: true });
    const session = [
      { type: 'session_meta', payload: { id } },
      { type: 'turn_context', payload: { model: 'example-model', effort: 'high' } },
    ];
    fs.writeFileSync(join(home, 'sessions', id + '.jsonl'), session.map(row => JSON.stringify(row)).join('\n'));
  }
  send({ type: 'item.completed', item: { type: 'agent_message', text: 'finished\nprivate last message' } });
  send({ type: 'turn.completed', usage: { input_tokens: 101, cached_input_tokens: 11, output_tokens: 23 } });
}
`;

export function writer(f: Pick<WorkFixture, 'root'>, name = 'worker-home') {
  const home = join(f.root, name);
  const script = join(home, 'stub.cjs');
  // The CLI template already contains a pristine starter. It looks up the
  // script beside the executable, so each copy records only its own calls.
  if (!existsSync(home)) {
    mkdirSync(home);
    writeFileSync(script, '#!' + process.execPath + '\n' + stub, { mode: 0o755 });
    if (process.platform === 'win32') compileStarter(home, 'writer');
  }
  const executable = process.platform === 'win32' ? join(home, 'writer.exe') : script;
  return {
    home,
    executable,
    calls: () =>
      !existsSync(join(home, 'calls'))
        ? []
        : readFileSync(join(home, 'calls'), 'utf8')
            .trim()
            .split('\n')
            .map(
              (line) =>
                JSON.parse(line) as {
                  args: string[];
                  input: string;
                  cwd: string;
                  scratch: string;
                  account?: string;
                  routed?: string;
                },
            ),
  };
}
