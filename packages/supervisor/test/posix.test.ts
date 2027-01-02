import './support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { start, inspect, cancel, recover } from '../src/posix/index.ts';
import type { Ticket, State } from '../src/posix/index.ts';
import { cleanup, holdsOutput, nativeFields, survives, witness } from './posix-oracle.ts';

const linux = process.platform === 'linux';
const fixture = fileURLToPath(new URL('./fixtures/process-tree.mjs', import.meta.url));
const adapter = new URL('../src/posix/index.ts', import.meta.url).href;
async function until<T>(read: () => T, accepts: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 60_000;
  do {
    const value = read();
    if (accepts(value)) return value;
    await delay(10);
  } while (Date.now() < deadline);
  throw new Error('test-observation-deadline');
}
function environment() {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-posix-'));
  const slot = join(folder, 'slot');
  const command = (scenario: string, timeoutMs = 60_000) => ({
    executable: process.execPath,
    cwd: folder,
    args: [fixture, folder, scenario],
    timeoutMs,
  });
  return { folder, slot, command };
}
async function leafReady(folder: string) {
  await until(() => existsSync(join(folder, 'leaf.json')), Boolean);
  return witness(folder, 'leaf');
}
async function ended(ticket: Ticket): Promise<State> {
  return until(
    () => inspect(ticket),
    (state) => state.state === 'confirmed-end',
  );
}
async function replacement(slot: string, folder: string) {
  const marker = join(folder, 'replacement');
  const command = {
    executable: process.execPath,
    cwd: folder,
    args: ['-e', "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker],
  };
  return { marker, command, launch: () => start(slot, command) };
}
function dispose(folder: string) {
  for (const role of ['root', 'branch', 'leaf']) {
    if (existsSync(join(folder, role + '.json'))) cleanup(witness(folder, role));
  }
  rmSync(folder, { recursive: true, force: true });
}

for (const scenario of ['grandchild', 'orphan', 'closed-pipe']) {
  test(
    'claim 9: ' + scenario + ' blocks replacement until OS-confirmed tree end',
    { skip: !linux },
    async () => {
      const env = environment();
      try {
        const ticket = await start(env.slot, env.command(scenario));
        const leaf = await leafReady(env.folder),
          root = witness(env.folder, 'root');
        assert.equal(nativeFields(root.stat)[2], String(root.pid), 'root process group');
        assert.equal(nativeFields(root.stat)[3], String(root.pid), 'root session');
        assert.equal(
          nativeFields(leaf.stat)[3],
          String(leaf.pid),
          'leaf has left the root session',
        );
        if (scenario === 'orphan' || scenario === 'closed-pipe')
          await until(
            () => survives(root),
            (live) => !live,
          );
        assert.equal(survives(leaf), true);
        if (scenario === 'closed-pipe') {
          await until(
            () => holdsOutput(leaf),
            (held) => !held,
          );
          for (let turn = 0; turn < 5; turn++) {
            await delay(20);
            assert.equal(survives(leaf), true);
            assert.notEqual(inspect(ticket).state, 'confirmed-end');
          }
        }
        assert.notEqual(inspect(ticket).state, 'confirmed-end');
        const next = await replacement(env.slot, env.folder);
        await assert.rejects(next.launch, /occupied/);
        assert.equal(existsSync(next.marker), false);
        cancel(ticket);
        assert.equal((await ended(ticket)).state, 'confirmed-end');
        assert.equal(survives(root), false);
        assert.equal(survives(leaf), false);
        await ended(await next.launch());
        assert.equal(readFileSync(next.marker, 'utf8'), 'ran');
      } finally {
        dispose(env.folder);
      }
    },
  );
}
test(
  'claim 9: lost reply and real client death preserve one request and keeper',
  { skip: !linux },
  async () => {
    const env = environment(),
      request = randomUUID();
    const client = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {start} from ${JSON.stringify(adapter)}; await start(...JSON.parse(process.argv[1])); setInterval(()=>{},1000);`,
        JSON.stringify([env.slot, env.command('orphan'), request]),
      ],
      { stdio: 'ignore' },
    );
    try {
      const leaf = await leafReady(env.folder);
      client.kill('SIGKILL');
      await new Promise<void>((done) => {
        if (client.exitCode !== null || client.signalCode) done();
        else client.once('exit', () => done());
      });
      const ticket = await start(env.slot, env.command('orphan'), request);
      assert.equal(ticket.generation, 1);
      assert.equal(readFileSync(join(env.folder, 'launches'), 'utf8'), 'root\n');
      assert.equal(survives(leaf), true);
      const recovered = JSON.parse(
        execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import {recover,inspect,cancel} from ${JSON.stringify(adapter)}; const t=recover(process.argv[1]); console.log(JSON.stringify({ticket:t,state:inspect(t)})); cancel(t);`,
            env.slot,
          ],
          { encoding: 'utf8' },
        ),
      ) as { ticket: Ticket; state: State };
      assert.deepEqual(recovered.ticket, ticket);
      assert.equal(recovered.state.state, 'running');
      await ended(ticket);
      assert.equal(survives(leaf), false);
      const next = await replacement(env.slot, env.folder);
      await ended(await next.launch());
      assert.ok(existsSync(next.marker));
    } finally {
      client.kill('SIGKILL');
      dispose(env.folder);
    }
  },
);
test(
  'claim 9: keeper death keeps a surviving orphan unconfirmed and blocks replacement',
  { skip: !linux },
  async () => {
    const env = environment();
    try {
      const ticket = await start(env.slot, env.command('orphan'));
      const leaf = await leafReady(env.folder);
      const keeper = readFileSync(join(env.slot, 'generation-1', 'keeper'), 'utf8').split('\n');
      process.kill(Number(keeper[1]), 'SIGKILL');
      await until(
        () => inspect(ticket),
        (state) => state.state === 'unconfirmed',
      );
      assert.equal(survives(leaf), true);
      assert.deepEqual(cancel(ticket), { state: 'unconfirmed', reason: 'keeper-lost' });
      const next = await replacement(env.slot, env.folder);
      await assert.rejects(next.launch, /occupied/);
      assert.equal(existsSync(next.marker), false);
    } finally {
      dispose(env.folder);
    }
  },
);
test(
  'deadline cancels a session-changing descendant and repeated requests do not relaunch',
  { skip: !linux },
  async () => {
    const env = environment();
    try {
      const request = randomUUID(),
        command = env.command('orphan', 4000);
      const tickets = await Promise.all([
        start(env.slot, command, request),
        start(env.slot, command, request),
      ]);
      assert.deepEqual(tickets[0], tickets[1]);
      const leaf = await leafReady(env.folder);
      await assert.rejects(
        start(env.slot, { ...command, timeoutMs: 5000 }, request),
        /request-conflict/,
      );
      await ended(tickets[0]!);
      assert.equal(survives(leaf), false);
      assert.equal(readFileSync(join(env.folder, 'launches'), 'utf8'), 'root\n');
    } finally {
      dispose(env.folder);
    }
  },
);
test(
  'unrepresentable paths and arguments refuse before reservation, valid Unicode executes',
  { skip: !linux },
  async () => {
    const env = environment();
    try {
      await assert.rejects(
        start(env.slot, { ...env.command('orphan'), cwd: env.folder + '\ud800' }),
      );
      await assert.rejects(start(env.slot, { ...env.command('orphan'), args: ['\ud800'] }));
      const invalid = Buffer.concat([Buffer.from(env.folder + '/'), Buffer.from([0xff])]);
      mkdirSync(invalid);
      const alias = join(env.folder, 'alias');
      symlinkSync(invalid, alias);
      await assert.rejects(start(env.slot, { ...env.command('orphan'), cwd: alias }));
      assert.equal(existsSync(env.slot), false);
      const unicode = join(env.folder, '雪');
      mkdirSync(unicode);
      const ticket = await start(env.slot, {
        executable: process.execPath,
        cwd: unicode,
        args: ['-e', 'process.stdout.write("雪")'],
      });
      await ended(ticket);
      assert.equal(readFileSync(join(env.slot, 'generation-1', 'output'), 'utf8'), '雪');
    } finally {
      dispose(env.folder);
    }
  },
);
test(
  'replayed dead caller is sealed before binding, malformed end evidence stays closed',
  { skip: !linux },
  async () => {
    const env = environment();
    try {
      const ticket = await start(env.slot, {
        executable: process.execPath,
        cwd: env.folder,
        args: ['-e', ''],
      });
      await ended(ticket);
      const original = JSON.parse(readFileSync(join(env.slot, 'generation-1', 'request'), 'utf8'));
      const generation = join(env.slot, 'generation-2');
      mkdirSync(generation);
      const token = randomUUID();
      writeFileSync(
        join(generation, 'request'),
        JSON.stringify({
          ...original,
          id: randomUUID(),
          token,
          parent: { pid: process.pid, created: randomUUID() + ':0' },
        }),
      );
      const recovered = recover(env.slot)!;
      assert.equal(inspect(recovered).state, 'launch-failed');
      writeFileSync(join(env.slot, 'generation-1', 'receipt'), 'invalid');
      assert.equal(inspect(ticket).state, 'unconfirmed');
    } finally {
      dispose(env.folder);
    }
  },
);
test('enabled WSL interop refuses launch before creating a slot', { skip: !linux }, () => {
  const env = environment();
  try {
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {start} from ${JSON.stringify(adapter)}; try { await start(...JSON.parse(process.argv[1])); process.exitCode=1; } catch(e) { console.log(e.message); }`,
        JSON.stringify([env.slot, env.command('orphan')]),
      ],
      { env: { ...process.env, WSL_INTEROP: '/invented/interop' }, encoding: 'utf8' },
    );
    assert.match(output, /unsupported-wsl-interop/);
    assert.equal(existsSync(env.slot), false);
  } finally {
    dispose(env.folder);
  }
});
test(
  'cancel still stops the job when a full disk refuses the record',
  { skip: !linux },
  async (t) => {
    const env = environment();
    try {
      const ticket = await start(env.slot, env.command('grandchild'));
      const leaf = await leafReady(env.folder);
      assert.ok(survives(leaf));
      const folder = join(env.slot, 'generation-' + ticket.generation);
      const full = Object.assign(new Error('no space left'), { code: 'ENOSPC' });
      const write = writeFileSync;
      const writes = t.mock.method(
        fs,
        'writeFileSync',
        (...args: Parameters<typeof writeFileSync>) => {
          if (String(args[0]).startsWith(join(folder, 'seal-'))) throw full;
          return write(...args);
        },
      );
      syncBuiltinESMExports();
      try {
        assert.throws(
          () => cancel(ticket),
          (error) => error === full,
        );
      } finally {
        writes.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(readFileSync(join(folder, 'cancel'), 'utf8'), '');
      await ended(ticket);
      assert.equal(survives(leaf), false);
    } finally {
      dispose(env.folder);
    }
  },
);
test(
  'concurrent inspect during cancel never observes a half-written cancel record',
  { skip: !linux },
  async () => {
    const env = environment();
    const workerCode = `
      import { parentPort } from 'node:worker_threads';
      const { inspect } = await import(${JSON.stringify(adapter)});
      parentPort.on('message', (ticket) => {
        const end = performance.now() + 25;
        let bad = null;
        while (performance.now() < end) {
          const state = inspect(ticket);
          if (state.state === 'unconfirmed') { bad = state; break; }
          if (state.state === 'confirmed-end') break;
        }
        parentPort.postMessage(bad);
      });
    `;
    const worker = new Worker(workerCode, { eval: true });
    try {
      for (let i = 0; i < 60; i++) {
        const slot = join(env.folder, `slot-${i}`);
        const ticket = await start(slot, {
          executable: process.execPath,
          cwd: env.folder,
          args: ['-e', 'setTimeout(() => {}, 60000)'],
        });
        const observed = new Promise<State | null>((resolve) => worker.once('message', resolve));
        worker.postMessage(ticket);
        const spinUntil = performance.now() + 0.2;
        while (performance.now() < spinUntil) {
          // Let the worker enter its inspect loop before cancel publishes the stop file.
        }
        cancel(ticket);
        const bad = await observed;
        assert.equal(bad, null, `iter ${i}: ${JSON.stringify(bad)}`);
        await ended(ticket);
      }
    } finally {
      await worker.terminate();
      dispose(env.folder);
    }
  },
);
