import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { identityProbe, runEnvironment, terminalStates } from '../src/host.ts';

const windows = process.platform === 'win32';
const supported = windows || process.platform === 'linux';
const host = new URL('../src/host.ts', import.meta.url).href;

function helperFolder(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-host-identity-')));
  if (windows) {
    const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    )![1]!;
    execFileSync(
      system('icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      { stdio: 'ignore', windowsHide: true },
    );
  }
  return folder;
}

test(
  'identity answers living, ended and unknown as the OS proves it',
  { skip: !supported },
  async (t) => {
    const folder = helperFolder();
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const probe = identityProbe(join(folder, 'helper'));
    const me = probe.current();
    assert.equal(me.pid, process.pid);
    assert.equal(probe.state(me), 'living');
    // Another start at the same PID is another process.
    const other = windows ? String(BigInt(me.created) + 1n) : me.created.replace(/:\d+$/, ':1');
    assert.equal(probe.state({ pid: me.pid, created: other }), 'ended');
    // A child reports its own identity, then is killed: its identity is proven ended.
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { identityProbe } = await import(${JSON.stringify(host)});` +
          `process.stdout.write(JSON.stringify(identityProbe(${JSON.stringify(join(folder, 'helper'))}).current()) + '\\n');` +
          'setInterval(() => {}, 1000);',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true },
    );
    const line = await new Promise<string>((resolve) =>
      createInterface({ input: child.stdout! }).once('line', resolve),
    );
    const identity = JSON.parse(line);
    assert.equal(identity.pid, child.pid);
    assert.equal(probe.state(identity), 'living');
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(probe.state(identity), 'ended');
    // What the probe cannot judge stays unknown: the other platform's form or an invalid PID.
    const foreign = windows
      ? {
          pid: me.pid,
          created: ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':7',
        }
      : { pid: me.pid, created: '133000000000000000' };
    assert.equal(probe.state(foreign), 'unknown');
    assert.equal(probe.state({ pid: 0, created: me.created }), 'unknown');
    assert.deepEqual(terminalStates, ['confirmed-end', 'launch-failed', 'crash-cleanup']);
  },
);

test('a job environment puts its own values over the caller environment, once per name', () => {
  const name = 'TEMRAX_HOST_TEST_VALUE';
  process.env[name] = 'inherited';
  try {
    const own = windows ? name.toLowerCase() : name;
    const environment = runEnvironment({ [own]: 'own' });
    assert.equal(environment[own], 'own');
    // Windows compares names without case: the inherited entry gives way; Linux keeps both.
    assert.equal(Object.hasOwn(environment, name), !windows);
    assert.equal(environment[name], windows ? undefined : 'inherited');
  } finally {
    delete process.env[name];
  }
});
