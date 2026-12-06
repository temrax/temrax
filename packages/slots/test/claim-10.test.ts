// Claim 10 (protective): at most N load slots and one exclusive window, excluding each other in
// both orders; after a crash only reap releases; a protected run ends only through cancel on the
// slot API. Every case runs real Node processes through the slot API and the host's supervisor,
// on Windows and Linux alike. The counter is the contenders' token folders (support/contender.ts),
// taken by exclusive folder creation and never derived from the slot state.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSlotsWith } from '../src/slots.ts';
import { SlotRefusal } from '../src/refusal.ts';
import { settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';
import { provisionCurrentHelper } from '../../supervisor/src/host.ts';

const script = fileURLToPath(new URL('./support/contender.ts', import.meta.url));
type Slots = Parameters<typeof settings>[0];

class Contender {
  readonly lines: string[] = [];
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  private readonly waiters: (() => void)[] = [];

  constructor(plan: object) {
    this.child = spawn(process.execPath, [script, JSON.stringify(plan)], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });
    this.exited = new Promise((resolve) => this.child.once('exit', (code) => resolve(code)));
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      this.lines.push(line);
      for (const wake of this.waiters.splice(0)) wake();
    });
  }
  has(prefix: string): boolean {
    return this.lines.some((line) => line.startsWith(prefix));
  }
  line(prefix: string): string | undefined {
    return this.lines.find((line) => line.startsWith(prefix));
  }
  async waitFor(prefix: string, ms = 60000): Promise<string> {
    const deadline = Date.now() + ms;
    for (;;) {
      const found = this.line(prefix);
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error(`no "${prefix}" in ${JSON.stringify(this.lines)}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }
  send(command: string): void {
    this.child.stdin!.write(command + '\n');
  }
  acquisition(): string {
    return this.line('held ')!.split(' ')[1]!;
  }
}

function world(t: TestContext, slots: Slots) {
  const root = stateRoot(t);
  const witness = join(root, 'witness');
  mkdirSync(witness);
  const started: Contender[] = [];
  t.after(() => {
    for (const contender of started) contender.child.kill();
  });
  const contender = (request: 'load' | 'exclusive', extra: object = {}) => {
    const created = new Contender({ stateRoot: root, witness, slots, request, ...extra });
    started.push(created);
    return created;
  };
  const api = openSlotsWith({ stateRoot: root, settings: settings(slots) }, { pollMs: 25 });
  const tokens = () => readdirSync(witness).sort();
  return { root, witness, contender, started, api, tokens };
}
const quiet = (ms = 1500) => new Promise((resolve) => setTimeout(resolve, ms));
const noViolation = (all: Contender[]) =>
  assert.deepEqual(
    all.filter((contender) => contender.has('violation')).map((c) => c.lines),
    [],
  );

// Every case below runs the helper of this process's store; the run names it (digest and path).
test('the helper these cases run', helperOptions(), (t) => {
  const { path, sha256 } = provisionCurrentHelper();
  t.diagnostic(`helper ${sha256} ${path}`);
});

test(
  'N+1 contenders: N hold at once, the next waits, the twin within capacity succeeds',
  helperOptions(),
  async (t) => {
    const { contender, started, tokens } = world(t, { load: 2 });
    const all = [contender('load'), contender('load'), contender('load')];
    // Two of the three are admitted; the third waits while both hold.
    await (async () => {
      for (;;) {
        if (all.filter((c) => c.has('held')).length >= 2) return;
        await quiet(50);
      }
    })();
    await quiet();
    const holding = all.filter((c) => c.has('held'));
    const waiting = all.filter((c) => !c.has('held'));
    assert.equal(holding.length, 2);
    assert.equal(waiting.length, 1);
    assert.deepEqual(tokens(), ['token-1', 'token-2']);
    // One release lets the waiting contender in.
    holding[0]!.send('release');
    assert.equal(await holding[0]!.exited, 0);
    await waiting[0]!.waitFor('held');
    for (const c of [holding[1]!, waiting[0]!]) c.send('release');
    for (const c of all) assert.equal(await c.exited, 0);
    noViolation(started);
  },
);

test('concurrent load and exclusive contenders never overlap', helperOptions(), async (t) => {
  const { contender, started, tokens } = world(t, { load: 2, lanes: 2 });
  const all = [
    contender('load', { holdMs: 300 }),
    contender('exclusive', { holdMs: 300 }),
    contender('load', { holdMs: 300, lanes: 2 }),
    contender('load', { holdMs: 300 }),
    contender('exclusive', { holdMs: 300 }),
    contender('load', { holdMs: 300 }),
  ];
  for (const c of all) assert.equal(await c.exited, 0, JSON.stringify(c.lines));
  noViolation(started);
  assert.deepEqual(tokens(), []);
});

test(
  'load slots and the window exclude each other in both acquisition orders',
  helperOptions(),
  async (t) => {
    const { contender, started } = world(t, { load: 2 });
    // Load first, then the window.
    const loaded = contender('load');
    await loaded.waitFor('held');
    const windowed = contender('exclusive');
    await quiet();
    assert.equal(windowed.has('held'), false, 'the window waits for the load hold');
    loaded.send('release');
    await windowed.waitFor('held');
    // Window first, then load.
    const after = contender('load');
    await quiet();
    assert.equal(after.has('held'), false, 'a load request waits for the window');
    windowed.send('release');
    await after.waitFor('held');
    after.send('release');
    for (const c of started) assert.equal(await c.exited, 0);
    noViolation(started);
  },
);

test(
  'holder death: the slot stays taken until reap releases it, and a living holder is kept',
  helperOptions(),
  async (t) => {
    const { contender, started, api, witness } = world(t, { load: 1 });
    const victim = contender('load');
    await victim.waitFor('held');
    const next = contender('load');
    await quiet(500);
    victim.child.kill('SIGKILL');
    await victim.exited;
    // The counter's own bookkeeping: the killed process cannot return its token.
    rmdirSync(join(witness, 'token-1'));
    await quiet();
    assert.equal(next.has('held'), false, 'no release without reap');
    const report = await api.reap();
    assert.deepEqual(
      report.released.map((entry) => [entry.acquisition, entry.reason]),
      [[victim.acquisition(), 'holder_ended']],
    );
    await next.waitFor('held');
    const again = await api.reap();
    assert.deepEqual(again.released, []);
    assert.deepEqual(again.kept, [
      { acquisition: next.acquisition(), entry: 'load', reason: 'holder_living' },
    ]);
    next.send('release');
    assert.equal(await next.exited, 0);
    noViolation(started.filter((c) => c !== victim));
  },
);

test('a protected run ends only through cancel on the slot API', helperOptions(), async (t) => {
  const { contender, api, started } = world(t, { load: 1, cancelWaitMs: 30000 });
  const holder = contender('load');
  await holder.waitFor('held');
  holder.send('run 600000');
  await holder.waitFor('running');
  // Every way around cancel is refused while the run lives.
  holder.send('try-release');
  assert.equal(await holder.waitFor('release-refused'), 'release-refused run_active');
  holder.send('try-run');
  assert.equal(await holder.waitFor('run-refused'), 'run-refused run_active');
  const reaped = await api.reap();
  assert.deepEqual(reaped.released, []);
  assert.deepEqual(
    reaped.kept.map((entry) => entry.reason),
    ['holder_living'],
  );
  // Cancel on the slot API stops the job and returns its confirmed end.
  assert.deepEqual(await api.cancel(holder.acquisition()), { outcome: 'ended' });
  const outcome = JSON.parse((await holder.waitFor('run ')).slice(4));
  assert.equal(outcome.outcome, 'ended');
  assert.equal(outcome.cancel, 'requested');
  holder.send('release');
  assert.equal(await holder.exited, 0);
  noViolation(started);
});

test(
  'after a holder dies during its run, reap waits for the run to end',
  helperOptions(),
  async (t) => {
    const { contender, api, root } = world(t, { load: 1 });
    const holder = contender('load');
    await holder.waitFor('held');
    // The run ends when the test creates its gate file, never by the clock. The holder dies only
    // once the protected process itself shows that it runs: before the launch a reserved start whose
    // marker is still there is no run, and reap may release it.
    const gate = join(root, 'gate');
    holder.send(`run-until ${gate}`);
    await holder.waitFor('running');
    const until = Date.now() + 60000;
    while (!existsSync(`${gate}.started`)) {
      assert.ok(Date.now() < until, 'the protected process did not start within 60 s');
      await quiet(25);
    }
    holder.child.kill('SIGKILL');
    await holder.exited;
    // The supervisor still runs the job: no replacement before its confirmed end.
    const early = await api.reap();
    assert.deepEqual(
      early.kept.map((entry) => entry.reason),
      ['run_unconfirmed'],
    );
    writeFileSync(gate, '');
    const deadline = Date.now() + 60000;
    for (;;) {
      const report = await api.reap();
      if (report.released.length === 1) break;
      assert.ok(Date.now() < deadline, JSON.stringify(report));
      await quiet(250);
    }
    assert.equal((await api.status()).holds.length, 0);
  },
);

/**
 * Reports keep their interval: the first comes no sooner than one interval into the run, each next
 * one no sooner than one interval after the last, and none claims more time than the caller saw
 * pass between its `run` call and the outcome. Holds for any count of reports, however slow the host.
 */
function assertReportSpacing(reports: readonly number[], intervalMs: number, measuredMs: number) {
  let previous = 0;
  for (const elapsed of reports) {
    assert.ok(elapsed - previous >= intervalMs, `reports closer than ${intervalMs} ms: ${reports}`);
    previous = elapsed;
  }
  assert.ok(previous <= measuredMs, `report of ${previous} ms in a run of ${measuredMs} ms`);
}

test(
  'a run past the runtime limit is cancelled for runtime_limit, never before its limit',
  helperOptions(),
  async (t) => {
    // The limit counts from the acquisition, so it leaves the supervisor's start several seconds;
    // whatever the host's speed, the run ends through the limit, at or after the hold's deadline.
    const root = stateRoot(t);
    const intervalMs = 500;
    const api = openSlotsWith(
      {
        stateRoot: root,
        settings: settings({ load: 1, runtimeLimitMs: 5000, reportIntervalMs: intervalMs }),
      },
      { pollMs: 25 },
    );
    const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
    const reports: number[] = [];
    const calledAt = Date.now();
    const outcome = await hold.run(
      { executable: process.execPath, cwd: root, args: ['-e', 'setTimeout(() => {}, 600000)'] },
      { report: (elapsed) => reports.push(elapsed) },
    );
    const endedAt = Date.now();
    assert.equal(outcome.outcome, 'ended', JSON.stringify(outcome));
    assert.equal(outcome.outcome === 'ended' && outcome.cancel, 'runtime_limit');
    assert.ok(endedAt >= hold.deadline, `ended ${hold.deadline - endedAt} ms before the limit`);
    assertReportSpacing(reports, intervalMs, endedAt - calledAt);
    assert.equal(await hold.cancelRequested(), true);
    await assert.rejects(
      hold.run({ executable: process.execPath, cwd: root, args: ['-e', ''] }),
      (error) => error instanceof SlotRefusal && error.code === 'cancel_requested',
    );
    await hold.release();
  },
);

test(
  'a run reports its elapsed time every reportIntervalMs while it lasts',
  helperOptions({ timeout: 120000 }),
  async (t) => {
    // The run lasts until its third report has arrived: the third report asks the slot API to
    // cancel it. So the count of reports is an event of the run, not a guess about the host's speed.
    // The runtime limit only bounds a run whose reports never come, so that such a run fails
    // through the assertions below rather than hanging.
    const root = stateRoot(t);
    const intervalMs = 300;
    const api = openSlotsWith(
      {
        stateRoot: root,
        settings: settings({ load: 1, runtimeLimitMs: 60000, reportIntervalMs: intervalMs }),
      },
      { pollMs: 25 },
    );
    const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
    const reports: number[] = [];
    let cancelled: ReturnType<typeof api.cancel> | undefined;
    const calledAt = Date.now();
    const outcome = await hold.run(
      { executable: process.execPath, cwd: root, args: ['-e', 'setTimeout(() => {}, 600000)'] },
      {
        report(elapsed) {
          reports.push(elapsed);
          if (reports.length === 3) cancelled = api.cancel(hold.acquisition);
        },
      },
    );
    const endedAt = Date.now();
    assert.ok(reports.length >= 3, `reports before the run ended: ${reports}`);
    assert.deepEqual(await cancelled, { outcome: 'ended' });
    assert.equal(outcome.outcome, 'ended', JSON.stringify(outcome));
    assert.equal(outcome.outcome === 'ended' && outcome.cancel, 'requested');
    assertReportSpacing(reports, intervalMs, endedAt - calledAt);
    await hold.release();
  },
);

test(
  'the counter itself sees more holders than tokens (positive control)',
  helperOptions(),
  async (t) => {
    // Two slots granted by the slot API against one token of the counter: the counter must object.
    const { contender } = world(t, { load: 2 });
    const all = [contender('load', { tokens: 1 }), contender('load', { tokens: 1 })];
    for (const c of all) await c.waitFor('held');
    assert.equal(all.filter((c) => c.has('violation')).length, 1);
    for (const c of all) c.send('release');
    for (const c of all) await c.exited;
  },
);
