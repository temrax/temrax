// Real child processes: invented stub CLIs (Node scripts written into the test's own temp
// folder) behind a test launcher. They show that the argument vector, the environment and the
// input reach a real process exactly as the provider built them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { releaseFor } from './support/view.ts';
import { claudeCliProvider, Secret } from '../src/index.ts';
import type { ProcessCommand, ProcessLauncher } from '../src/index.ts';
import {
  fixtureCodexProvider as codexCliProvider,
  ANTHROPIC_KEY,
  claudeStatus,
  claudeStream,
  codexStream,
  readIn,
  supervisedFixture,
} from './support/fixtures.ts';

// The stub records what it received and answers from the files beside it.
const STUB = `
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
let input = '';
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args, input, env: process.env }) + '\\n');
  const name = args.includes('status') ? 'status.txt' : 'stream.txt';
  process.stdout.write(fs.readFileSync(path.join(dir, name), 'utf8'));
});
`;

function launch(dir: string): ProcessLauncher {
  return (command: ProcessCommand) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [join(dir, 'stub.cjs'), ...command.args], {
        cwd: dir,
        env: command.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => (stdout += data));
      child.stderr.on('data', (data) => (stderr += data));
      child.on('error', () =>
        resolve({ started: false, code: null, stdout, stderr, aborted: false, expired: false }),
      );
      child.on('close', (code) =>
        resolve({ started: true, code, stdout, stderr, aborted: false, expired: false }),
      );
      child.stdin.end(command.input);
    });
}

function setup(t: test.TestContext, status: string, stream: string) {
  const dir = mkdtempSync(join(tmpdir(), 'router-stub-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'stub.cjs'), STUB);
  writeFileSync(join(dir, 'status.txt'), status);
  writeFileSync(join(dir, 'stream.txt'), stream);
  const calls = () =>
    readFileSync(join(dir, 'calls.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as { args: string[]; input: string; env: Record<string, string> },
      );
  return { dir, calls };
}

test('stub Claude CLI under API billing: exact arguments, the key only as ANTHROPIC_API_KEY, the prompt on stdin', async (t) => {
  const { dir, calls } = setup(
    t,
    JSON.stringify(claudeStatus.api),
    claudeStream('example-claude-large', 'success'),
  );
  const adapter = claudeCliProvider({
    billing: 'api',
    executable: process.execPath,
    environment: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      ANTHROPIC_AUTH_TOKEN: 'inherited',
      TEMRAX_EXAMPLE_ANTHROPIC_KEY: 'inherited',
    },
    launch: supervisedFixture(launch(dir)),
    maxBudgetUsd: 5,
  });
  const result = await adapter.attempt({
    operation: 'review',
    model: 'example-claude-large',
    effort: 'high',
    prompt: 'Review the change.',
    credential: new Secret(ANTHROPIC_KEY),
    release: releaseFor(dir),
  });
  assert.equal(result.outcome, 'completed');
  const [status, run] = calls();
  assert.deepEqual(status!.args.slice(-3), ['auth', 'status', '--json']);
  assert.deepEqual(run!.args.slice(0, 6), [
    '--print',
    '--restricted',
    '--permission-mode',
    'dontAsk',
    '--tools',
    'Read,Glob,Grep',
  ]);
  assert.equal(run!.input, 'Review the change.');
  assert.equal(run!.env.ANTHROPIC_API_KEY, ANTHROPIC_KEY);
  assert.equal(run!.env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(run!.env.TEMRAX_EXAMPLE_ANTHROPIC_KEY, undefined);
  assert.ok(!JSON.stringify(result).includes(ANTHROPIC_KEY));
});

test('stub Codex CLI on the subscription: no key variable reaches the process', async (t) => {
  const { dir, calls } = setup(t, 'Logged in using ChatGPT', codexStream('success'));
  const adapter = codexCliProvider({
    executable: process.execPath,
    environment: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      OPENAI_API_KEY: 'inherited',
      CODEX_API_KEY: 'inherited',
    },
    launch: supervisedFixture(launch(dir)),
    modelEvidence: async () => ({
      model: 'example-gpt-large',
      effort: 'high',
      commands: readIn(dir),
    }),
  });
  const result = await adapter.attempt({
    operation: 'review',
    model: 'example-gpt-large',
    effort: 'high',
    prompt: 'Review.',
    credential: null,
    release: releaseFor(dir),
  });
  assert.equal(result.outcome, 'completed');
  for (const call of calls()) {
    assert.equal(call.env.OPENAI_API_KEY, undefined);
    assert.equal(call.env.CODEX_API_KEY, undefined);
  }
  assert.equal(calls()[1]!.args.at(-1), '-');
  assert.equal(calls()[1]!.input, 'Review.');
});
