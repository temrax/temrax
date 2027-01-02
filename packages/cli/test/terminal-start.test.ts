import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { terminalStart } from '../src/progress.ts';
import { makeHost } from './support/world.ts';

test('human terminal hears one start line before the command result, even on early refusal', (t) => {
  const { root, home } = makeHost(t);
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  // Simulate a terminal in a fresh process. Keep the real entry point and command dispatch.
  const invoke = (flags: string) => {
    const setup = `const streams=[process.stdin,process.stdout,process.stderr];
    streams.forEach((s,i)=>Object.defineProperty(s,'isTTY',{value:'${flags}'[i]==='1'}));
    const order=[];
    for (const s of ['stdout','stderr']){
      const write=process[s].write.bind(process[s]);
      process[s].write=(x,...rest)=>{order.push(s);return write(x,...rest)};
    }
    process.on('exit',()=>{if(order.includes('stderr')&&order[0]!=='stderr')process.exitCode=99});`;
    const child = spawnSync(
      process.execPath,
      [
        '--import',
        'data:text/javascript,' + encodeURIComponent(setup),
        entry,
        'doctor',
        '--unknown',
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        cwd: root,
        timeout: 30000,
        env: {
          HOME: home,
          USERPROFILE: home,
          SystemRoot: process.env.SystemRoot,
          PATH: process.env.PATH,
        },
      },
    );
    assert.equal(child.error, undefined);
    assert.equal(child.status, 3, child.stderr);
    assert.equal(child.stdout.trimEnd().split('\n').length, 1);
    assert.equal(JSON.parse(child.stdout).refusal, 'invalid_option');
    return child.stderr;
  };
  assert.equal(invoke('111'), 'Checking the Temrax installation.\n');
  assert.equal(invoke('101'), '');
});

test('only interactive project commands announce a step, never client or background calls', (t) => {
  const { host, output } = makeHost(t);
  const terminal = () => ({ show: () => {}, ask: async () => null });
  const start = (args: string[], environment: Record<string, string> = {}, interactive = true) => {
    output.stderr = '';
    terminalStart({ ...host, environment, terminal: interactive ? terminal : () => null }, args);
    assert.equal(output.stdout, '');
    return output.stderr;
  };
  assert.equal(start(['init']), 'Looking for tests in the project.\n');
  assert.equal(start(['observe']), 'Reading project activity.\n');
  assert.equal(start(['deliver']), 'Checking the branch for delivery.\n');
  assert.equal(start(['deliver'], {}, false), '');
  for (const args of [
    ['deliver', '--target', 'x'],
    ['deliver', 'extra'],
    ['doctor', '--help'],
    ['init', '--json'],
    ['observe', 'hook'],
    ['observe', 'emit'],
    ['observe', 'session'],
    ['verify', 'run'],
  ])
    assert.equal(start(args), '');
  for (const name of [
    'CI',
    'CODEX_THREAD_ID',
    'CLAUDECODE',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ROUTED_BY_TEMRAX',
    'TEMRAX_BACKGROUND_OBSERVE',
    'CODEX_SANDBOX',
  ])
    assert.equal(start(['deliver'], { [name]: '1' }), '', name);
});
