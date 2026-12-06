// Claim 10 counter-test (Gegenprobe). The oracle is written from the slots README, REQ-SLOTS-001 to
// -004, REQ-SUP-005, claim 10 and records 0007 and 0008 only. It keeps its own count of who holds
// what, from what the API hands to callers and from the process lifecycle this file controls: a
// hold counts from the moment its `acquire` resolved (or its holder reported it) until its release
// was requested, which lies inside the real hold, so every overlap the oracle sees is a real one.
// `status()` and `reap()` answers are compared with the oracle, never used to build it.
import '../../supervisor/test/support/helper-store.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { executionDefaults, type ExecutionSettings } from '@temrax/core/execution';
import { openSlots, SlotRefusal } from '../src/index.ts';
import { realProbe } from './support/probe.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';
import { provisionCurrentHelper } from '../../supervisor/src/host.ts';

type Slots = ReturnType<typeof openSlots>;
type Hold = Awaited<ReturnType<Slots['acquire']>>;
type AcquireRequest = Parameters<Slots['acquire']>[0];
type RunCommand = Parameters<Hold['run']>[0];

const entryUrl = new URL('../src/index.ts', import.meta.url).href;
/**
 * Liveness guard for an answer: how long the oracle waits for an event before it calls the run
 * stuck. It measures nothing: that an acquisition was permitted at once is shown by the order of
 * events (no release lies between the call and its admission), not by its latency.
 */
const ANSWER_MS = 30000;
/** Least time a contender that must wait is watched after it joined the queue. */
const WAIT_WATCH_MS = 1500;
/** Clock rounding allowance for deadline comparisons. */
const CLOCK_SLACK_MS = 5;
const label = 'oracle';
const latencies: number[] = [];

const loadRequest = (lanes: number): AcquireRequest => ({ request: 'load', lanes });
const windowRequest: AcquireRequest = { request: 'exclusive' };

function settingsWith(slots: Partial<ExecutionSettings['slots']>): ExecutionSettings {
  return { ...executionDefaults, slots: { ...executionDefaults.slots, ...slots } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function codeOf(error: unknown): string {
  return error instanceof SlotRefusal ? error.code : `unexpected: ${String(error)}`;
}

function sorted(values: readonly number[]): number[] {
  return [...values].sort((x, y) => x - y);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Identity = Parameters<ReturnType<typeof realProbe>['state']>[0];

/**
 * What the host's identity probe says about the protected process, by the identity it published
 * about itself (see `sleeper`): `ended` only when the operating system proves that this PID with
 * this start time is gone. The system hands a freed PID to the next new process at once, so "a
 * process answers at this PID" is no proof that the protected process lives; the start time is.
 */
function lifeOf(identity: Identity): 'living' | 'ended' | 'unknown' {
  return realProbe().state(identity);
}

/** The README asks for a state root only the user may write; on Linux a temporary folder is one. */
function restrictToUser(folder: string): void {
  const systemRoot = process.env['SystemRoot'];
  assert.ok(systemRoot !== undefined, 'SystemRoot is not set');
  const system32 = join(systemRoot, 'System32');
  const who = spawnSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
  });
  const sid = /"(S-1-[0-9-]+)"\s*$/u.exec(who.stdout.trim())?.[1];
  assert.ok(sid !== undefined, 'no user SID from whoami');
  const acl = spawnSync(
    join(system32, 'icacls.exe'),
    [folder, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`],
    { encoding: 'utf8' },
  );
  assert.equal(acl.status, 0, acl.stdout + acl.stderr);
}

// ---------------------------------------------------------------------------------------------
// The oracle: its own count of holds, from caller-visible events only.

interface OracleHold {
  readonly key: string;
  readonly acquisition: string;
  readonly entry: 'load' | 'window';
  readonly slots: readonly number[];
  dead: boolean;
}

class Oracle {
  readonly n: number;
  readonly holds = new Map<string, OracleHold>();
  readonly violations: string[] = [];
  readonly trace: string[] = [];
  readonly seen = new Set<string>();
  windowAdmissions = 0;
  loadAdmissions = 0;
  maxLanes = 0;

  constructor(n: number) {
    this.n = n;
  }

  describe(): string {
    return [...this.holds.values()]
      .map(
        (hold) => `${hold.key}:${hold.entry}[${hold.slots.join(',')}]${hold.dead ? '+dead' : ''}`,
      )
      .join(' ');
  }

  heldLanes(): number {
    let lanes = 0;
    for (const hold of this.holds.values()) if (hold.entry === 'load') lanes += hold.slots.length;
    return lanes;
  }

  admit(
    key: string,
    request: AcquireRequest | undefined,
    entry: string,
    slots: readonly number[],
    acquisition: string,
  ): void {
    const fail = (why: string): void => {
      this.violations.push(
        `${key} admitted ${entry} [${slots.join(',')}]: ${why}; oracle holds: ${this.describe()}`,
      );
    };
    const held = [...this.holds.values()];
    const window = held.find((hold) => hold.entry === 'window');
    const lanes = this.heldLanes();
    const taken = new Set(held.flatMap((hold) => hold.slots));
    if (request === undefined) fail('no request recorded');
    else if (request.request === 'exclusive') {
      if (entry !== 'window') fail('an exclusive request gave no window');
      if (window !== undefined) fail(`the window is held by ${window.key}`);
      if (lanes > 0) fail(`${lanes} load slots are held`);
      if (slots.length > 0) fail('the window carries load slot numbers');
    } else {
      if (entry !== 'load') fail('a load request gave no load hold');
      if (window !== undefined) fail(`the window is held by ${window.key}`);
      // Every request of this file names its lanes; the README gives no default.
      const wanted = request.lanes ?? Number.NaN;
      if (slots.length !== wanted) fail(`${slots.length} slots for ${wanted} lanes`);
      if (lanes + wanted > this.n) fail(`${lanes} + ${wanted} exceeds N = ${this.n}`);
      if (new Set(slots).size !== slots.length) fail('a slot number repeats');
      for (const slot of slots) {
        if (!Number.isInteger(slot) || slot < 1 || slot > this.n) fail(`slot ${slot} outside 1..N`);
        if (taken.has(slot)) fail(`slot ${slot} is held`);
      }
    }
    if (this.holds.has(key)) fail('the key already holds');
    if (!/^[0-9a-f]{32}$/u.test(acquisition)) fail('acquisition is not 32 lowercase hex digits');
    if (this.seen.has(acquisition)) fail('acquisition reused');
    this.seen.add(acquisition);
    const own: OracleHold = {
      key,
      acquisition,
      entry: entry === 'window' ? 'window' : 'load',
      slots: [...slots],
      dead: false,
    };
    this.holds.set(key, own);
    if (own.entry === 'window') this.windowAdmissions += 1;
    else this.loadAdmissions += 1;
    this.maxLanes = Math.max(this.maxLanes, this.heldLanes());
    this.trace.push(`+ ${key} ${entry} [${slots.join(',')}]`);
  }

  free(key: string): void {
    if (!this.holds.delete(key)) this.violations.push(`${key}: release of a hold the oracle lacks`);
    this.trace.push(`- ${key}`);
  }

  /** The holder process of these holds was killed and its exit observed. */
  markDead(prefix: string): void {
    for (const hold of this.holds.values()) if (hold.key.startsWith(prefix)) hold.dead = true;
    this.trace.push(`x ${prefix}`);
  }

  /** Called right before `reap()`: from here on the holds of dead holders may be released. */
  reapCalled(): string[] {
    const dead = [...this.holds.values()].filter((hold) => hold.dead);
    for (const hold of dead) this.holds.delete(hold.key);
    this.trace.push(`reap ${dead.map((hold) => hold.key).join(' ')}`);
    return dead.map((hold) => hold.acquisition).sort();
  }

  byAcquisition(acquisition: string): OracleHold | undefined {
    return [...this.holds.values()].find((hold) => hold.acquisition === acquisition);
  }

  acquisitions(): string[] {
    return [...this.holds.values()].map((hold) => hold.acquisition).sort();
  }

  check(): void {
    assert.deepEqual(this.violations, [], `oracle trace:\n${this.trace.join('\n')}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Fixture: a fresh temporary folder per test, child holders and in-process contenders.

interface Fixture {
  readonly stateRoot: string;
  readonly work: string;
  readonly helper: string;
  readonly holders: HolderProcess[];
  readonly abort: AbortController;
}

function fixture(t: TestContext): Fixture {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-claim10-')));
  if (process.platform === 'win32') restrictToUser(root);
  const work = join(root, 'work');
  const stateRoot = join(root, 'state');
  mkdirSync(work);
  mkdirSync(stateRoot);
  const helper = join(work, 'holder.mjs');
  writeFileSync(helper, holderSource);
  const fx: Fixture = { stateRoot, work, helper, holders: [], abort: new AbortController() };
  t.after(async () => {
    fx.abort.abort();
    await Promise.all(fx.holders.map((holder) => holder.stop()));
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });
  return fx;
}

/** A child holder: one process, commands on stdin, events as JSON lines on stdout. */
const holderSource = `import { writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

let api = null;
let slots = null;
const holds = new Map();
const controllers = new Map();
const send = (event) => writeSync(1, JSON.stringify(event) + '\\n');
const codeOf = (error) =>
  api !== null && error instanceof api.SlotRefusal
    ? error.code
    : 'unexpected: ' + String(error && error.stack ? error.stack : error);

async function handle(message) {
  const ref = message.ref;
  const id = message.id;
  if (message.cmd === 'open') {
    api = await import(message.entry);
    slots = api.openSlots({ stateRoot: message.stateRoot, settings: message.settings });
    send({ event: 'ready', ref, pid: process.pid });
  } else if (message.cmd === 'acquire') {
    const controller = new AbortController();
    controllers.set(id, controller);
    try {
      const hold = await slots.acquire(message.request, {
        label: message.label,
        signal: controller.signal,
        queued: (wait) => send({ event: 'queued', ref: 'queued:' + id, id, window: wait.window }),
      });
      holds.set(id, hold);
      send({
        event: 'acquired',
        ref,
        id,
        acquisition: hold.acquisition,
        entry: hold.entry,
        slots: Array.from(hold.slots || []),
      });
    } catch (error) {
      send({ event: 'refused', ref, id, code: codeOf(error) });
    }
  } else if (message.cmd === 'release') {
    try {
      await holds.get(id).release();
      send({ event: 'released', ref, id });
    } catch (error) {
      send({ event: 'release_refused', ref, id, code: codeOf(error) });
    }
  } else if (message.cmd === 'run') {
    try {
      const outcome = await holds.get(id).run(message.command);
      send({ event: 'run_outcome', ref, id, outcome });
    } catch (error) {
      send({ event: 'run_refused', ref, id, code: codeOf(error) });
    }
  } else if (message.cmd === 'cancelRequested') {
    send({ event: 'cancel_requested', ref, id, value: await holds.get(id).cancelRequested() });
  }
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line);
  handle(message).catch((error) => send({ event: 'error', ref: message.ref, code: codeOf(error) }));
});
lines.on('close', () => process.exit(0));
`;

interface HolderEvent {
  readonly event: string;
  readonly ref?: string;
  readonly id?: string;
  readonly code?: string;
  readonly acquisition?: string;
  readonly entry?: string;
  readonly slots?: readonly number[];
  readonly outcome?: { readonly outcome: string; readonly cancel?: string | null };
  readonly value?: unknown;
  readonly pid?: number;
}

interface Received {
  readonly event: HolderEvent;
  readonly at: number;
}

class HolderProcess {
  readonly name: string;
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  readonly received: Received[] = [];
  readonly requests = new Map<string, AcquireRequest>();
  readonly sentAt = new Map<string, number>();
  pid = 0;
  stderr = '';
  alive = true;
  private text = '';
  private counter = 0;
  private readonly oracle: Oracle;
  private readonly listeners = new Set<() => void>();

  constructor(fx: Fixture, name: string, oracle: Oracle) {
    this.name = name;
    this.oracle = oracle;
    const env = { ...process.env };
    delete env['NODE_TEST_CONTEXT'];
    this.child = spawn(process.execPath, [fx.helper], { stdio: ['pipe', 'pipe', 'pipe'], env });
    this.exited = new Promise((resolve) => {
      this.child.once('exit', () => {
        this.alive = false;
        resolve();
      });
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.take(chunk));
    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.stdin?.on('error', () => undefined);
    fx.holders.push(this);
  }

  static async start(
    fx: Fixture,
    name: string,
    oracle: Oracle,
    settings: ExecutionSettings,
  ): Promise<HolderProcess> {
    const holder = new HolderProcess(fx, name, oracle);
    const ref = holder.send('open', { entry: entryUrl, stateRoot: fx.stateRoot, settings });
    holder.pid = (await holder.waitRef(ref, ANSWER_MS)).pid ?? 0;
    return holder;
  }

  key(id: string): string {
    return `${this.name}/${id}`;
  }

  private take(chunk: string): void {
    this.text += chunk;
    for (let newline = this.text.indexOf('\n'); newline >= 0; newline = this.text.indexOf('\n')) {
      const event = JSON.parse(this.text.slice(0, newline)) as HolderEvent;
      this.text = this.text.slice(newline + 1);
      this.received.push({ event, at: Date.now() });
      if (event.event === 'acquired' && event.id !== undefined) {
        const sent = this.sentAt.get(event.id);
        if (sent !== undefined) latencies.push(Date.now() - sent);
        this.oracle.admit(
          this.key(event.id),
          this.requests.get(event.id),
          event.entry ?? '',
          event.slots ?? [],
          event.acquisition ?? '',
        );
      }
    }
    for (const listener of [...this.listeners]) listener();
  }

  send(cmd: string, fields: Record<string, unknown>, ref = `${cmd}-${++this.counter}`): string {
    this.child.stdin?.write(`${JSON.stringify({ cmd, ref, ...fields })}\n`);
    return ref;
  }

  find(ref: string): Received | undefined {
    return this.received.find((received) => received.event.ref === ref);
  }

  waitRef(ref: string, ms: number): Promise<HolderEvent> {
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        this.listeners.delete(check);
      };
      const check = (): void => {
        const hit = this.find(ref);
        if (hit !== undefined) {
          done();
          resolve(hit.event);
        }
      };
      const timer = setTimeout(() => {
        done();
        const events = JSON.stringify(this.received.map((received) => received.event));
        reject(
          new Error(`${this.name}: no answer to ${ref} in ${ms} ms; ${events}; ${this.stderr}`),
        );
      }, ms);
      this.listeners.add(check);
      check();
    });
  }

  /** Sends an acquisition; its answer carries the reference `acquire:<id>`. */
  acquire(id: string, request: AcquireRequest): void {
    this.requests.set(id, request);
    this.sentAt.set(id, Date.now());
    this.send('acquire', { id, request, label }, `acquire:${id}`);
  }

  settled(id: string): Received | undefined {
    return this.find(`acquire:${id}`);
  }

  async acquired(id: string, ms = ANSWER_MS): Promise<HolderEvent> {
    const event = await this.waitRef(`acquire:${id}`, ms);
    assert.equal(event.event, 'acquired', `${this.key(id)} refused: ${event.code}`);
    return event;
  }

  /** Waits for the README's `queued` notice of the request; it must not settle without queuing. */
  async queued(id: string): Promise<void> {
    const notice = `queued:${id}`;
    await waitUntil(
      () => this.find(notice) !== undefined || this.settled(id) !== undefined,
      ANSWER_MS,
      `${this.key(id)} joining the queue`,
    );
    const settled = this.settled(id)?.event;
    assert.ok(
      this.find(notice) !== undefined,
      `${this.key(id)} settled without queuing: ${JSON.stringify(settled)}`,
    );
  }

  async stillWaiting(id: string, ms: number): Promise<void> {
    await sleep(ms);
    const settled = this.settled(id);
    assert.equal(settled, undefined, `${this.key(id)} settled: ${JSON.stringify(settled?.event)}`);
  }

  /** Release as the oracle counts it: the hold stops counting when the release is requested. */
  async release(id: string): Promise<HolderEvent> {
    this.oracle.free(this.key(id));
    const event = await this.waitRef(this.send('release', { id }), ANSWER_MS);
    assert.equal(event.event, 'released', `${this.key(id)} release refused: ${event.code}`);
    return event;
  }

  /** A release the contract refuses; the oracle keeps counting the hold. */
  async refusedRelease(id: string): Promise<string | undefined> {
    const event = await this.waitRef(this.send('release', { id }), ANSWER_MS);
    assert.equal(event.event, 'release_refused', `${this.key(id)}: release was not refused`);
    return event.code;
  }

  async kill(): Promise<void> {
    this.child.kill('SIGKILL');
    await this.exited;
    this.oracle.markDead(`${this.name}/`);
  }

  async stop(): Promise<void> {
    if (this.alive) this.child.kill('SIGKILL');
    await this.exited;
  }
}

/** An in-process contender; the oracle counts its hold from the resolution of `acquire`. */
class LocalContender {
  readonly key: string;
  readonly calledAt: number;
  readonly done: Promise<void>;
  state: 'waiting' | 'held' | 'refused' = 'waiting';
  hold: Hold | undefined;
  code: string | undefined;
  settledAt = 0;
  joined = false;
  private readonly oracle: Oracle;
  private readonly controller = new AbortController();
  private readonly notice: Promise<void>;

  constructor(fx: Fixture, slots: Slots, oracle: Oracle, key: string, request: AcquireRequest) {
    this.key = key;
    this.oracle = oracle;
    const signal = AbortSignal.any([this.controller.signal, fx.abort.signal]);
    let heard = (): void => undefined;
    this.notice = new Promise((resolve) => {
      heard = resolve;
    });
    const queued = (): void => {
      this.joined = true;
      heard();
    };
    this.calledAt = Date.now();
    this.done = slots.acquire(request, { label, signal, queued }).then(
      (hold) => {
        this.settledAt = Date.now();
        this.hold = hold;
        this.state = 'held';
        oracle.admit(key, request, hold.entry, hold.slots, hold.acquisition);
      },
      (error: unknown) => {
        this.settledAt = Date.now();
        this.state = 'refused';
        this.code = codeOf(error);
      },
    );
  }

  abort(): void {
    this.controller.abort();
  }

  /** Waits for the README's `queued` notice; the request must not settle without queuing. */
  async queued(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ANSWER_MS);
    });
    await Promise.race([this.notice, this.done, timeout]);
    clearTimeout(timer);
    assert.ok(this.joined, `${this.key} did not join the queue: ${this.state} ${this.code ?? ''}`);
  }

  async within(ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    const settled = await Promise.race([this.done.then(() => true), timeout]);
    clearTimeout(timer);
    return settled;
  }

  async held(ms = ANSWER_MS): Promise<Hold> {
    assert.ok(await this.within(ms), `${this.key} still waits after ${ms} ms`);
    assert.equal(this.state, 'held', `${this.key} refused: ${this.code}`);
    assert.ok(this.hold !== undefined);
    return this.hold;
  }

  async refused(ms: number): Promise<string | undefined> {
    assert.ok(await this.within(ms), `${this.key} still waits after ${ms} ms`);
    assert.equal(this.state, 'refused', `${this.key} was admitted`);
    return this.code;
  }

  assertWaiting(): void {
    assert.equal(this.state, 'waiting', `${this.key} settled as ${this.state} (${this.code})`);
  }

  async release(): Promise<void> {
    assert.ok(this.hold !== undefined, `${this.key} holds nothing`);
    this.oracle.free(this.key);
    await this.hold.release();
  }
}

/**
 * Compares `status()` with the oracle. `waiting` counts the living contenders that must wait;
 * `deadWaiting` is how many killed contenders may still be listed, which the README allows until
 * `reap` drops them.
 */
async function compareStatus(
  slots: Slots,
  oracle: Oracle,
  waiting: number,
  deadWaiting = 0,
): Promise<Awaited<ReturnType<Slots['status']>>> {
  const status = await slots.status();
  const listed = status.holds.map((hold) => hold.acquisition).sort();
  assert.deepEqual(listed, oracle.acquisitions(), 'status holds differ from the oracle');
  for (const hold of status.holds) {
    const own = oracle.byAcquisition(hold.acquisition);
    assert.ok(own !== undefined);
    assert.equal(hold.entry, own.entry, `entry of ${own.key}`);
    if (own.entry === 'load') assert.deepEqual(sorted(hold.slots), sorted(own.slots));
    assert.equal(hold.holderState, own.dead ? 'ended' : 'living', `holder state of ${own.key}`);
  }
  const living = status.waiting.filter((contender) => contender.holderState === 'living');
  const ended = status.waiting.filter((contender) => contender.holderState === 'ended');
  assert.equal(living.length, waiting, 'waiting contenders differ from the oracle');
  assert.equal(living.length + ended.length, status.waiting.length, 'a contender is unjudged');
  assert.ok(ended.length <= deadWaiting, `${ended.length} dead contenders listed`);
  return status;
}

/** The protected process: it writes its PID and then its own start time (`support/sleeper.ts`). */
function sleeper(work: string, name: string): { command: RunCommand; pidFile: string } {
  const pidFile = join(work, `${name}.pid`);
  return {
    pidFile,
    command: {
      executable: process.execPath,
      cwd: work,
      args: [fileURLToPath(new URL('./support/sleeper.ts', import.meta.url)), pidFile],
    },
  };
}

/** The identity the protected process published about itself, once it did. */
async function startFrom(pidFile: string, ms: number): Promise<Identity> {
  const published = `${pidFile}.identity`;
  const failed = `${pidFile}.error`;
  await waitUntil(
    () => {
      // A process that could not get its start time says why; waiting on would hide the cause.
      if (existsSync(failed)) assert.fail(`the protected process: ${readFileSync(failed, 'utf8')}`);
      return existsSync(published) && readFileSync(published, 'utf8') !== '';
    },
    ms,
    'the protected process publishing its identity',
  );
  return JSON.parse(readFileSync(published, 'utf8')) as Identity;
}

async function pidFrom(pidFile: string, ms: number): Promise<number> {
  const until = Date.now() + ms;
  while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8') === '') {
    assert.ok(Date.now() < until, `the protected run did not start within ${ms} ms`);
    await sleep(25);
  }
  return Number(readFileSync(pidFile, 'utf8'));
}

async function waitUntil(condition: () => boolean, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  while (!condition()) {
    assert.ok(Date.now() < until, `${what} not reached within ${ms} ms`);
    await sleep(20);
  }
}

// ---------------------------------------------------------------------------------------------
// 0. The oracle itself: it flags what claim 10 forbids and passes a lawful sequence.

// Every case below runs the helper of this process's store; the run names it (digest and path).
test('the helper these cases run', helperOptions(), (t) => {
  const { path, sha256 } = provisionCurrentHelper();
  t.diagnostic(`helper ${sha256} ${path}`);
});

test('oracle self-check: the counter flags what claim 10 forbids', helperOptions(), () => {
  const id = (n: number): string => n.toString(16).padStart(32, '0');
  const lawful = new Oracle(2);
  lawful.admit('a', loadRequest(1), 'load', [1], id(1));
  lawful.admit('b', loadRequest(1), 'load', [2], id(2));
  lawful.free('a');
  lawful.free('b');
  lawful.admit('w', windowRequest, 'window', [], id(3));
  lawful.free('w');
  assert.deepEqual(lawful.violations, []);

  const broken = new Oracle(2);
  broken.admit('a', loadRequest(2), 'load', [1, 2], id(1));
  broken.admit('b', loadRequest(1), 'load', [1], id(2));
  broken.admit('w', windowRequest, 'window', [], id(3));
  broken.free('a');
  broken.free('b');
  broken.admit('c', loadRequest(1), 'load', [1], id(4));
  broken.free('w');
  broken.free('c');
  broken.admit('d', loadRequest(1), 'load', [3], id(1));
  broken.markDead('d');
  const flagged = (key: string, text: string): boolean =>
    broken.violations.some((line) => line.startsWith(`${key} `) && line.includes(text));
  assert.ok(flagged('b', 'exceeds N = 2'));
  assert.ok(flagged('b', 'slot 1 is held'));
  assert.ok(flagged('w', '3 load slots are held'));
  assert.ok(flagged('c', 'the window is held by w'));
  assert.ok(flagged('d', 'slot 3 outside 1..N'));
  assert.ok(flagged('d', 'acquisition reused'));
  assert.equal(broken.violations.length, 6);
  assert.deepEqual(broken.reapCalled(), [id(1)]);
});

// ---------------------------------------------------------------------------------------------
// 1. Load slots and the exclusive window exclude each other (REQ-SLOTS-004, claim 10).

test(
  'claim 10: load slots and the window exclude each other in both orders and when started together',
  helperOptions({ timeout: 180000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 2,
      lanes: 2,
      stateDir: 'exclusion',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(2);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const [a, b] = await Promise.all([
      HolderProcess.start(fx, 'a', oracle, settings),
      HolderProcess.start(fx, 'b', oracle, settings),
    ]);

    // Load first, then the window: the window waits until the load hold is released.
    a.acquire('load-1', loadRequest(1));
    assert.deepEqual((await a.acquired('load-1')).slots, [1]);
    b.acquire('window-1', windowRequest);
    await b.queued('window-1');
    await b.stillWaiting('window-1', WAIT_WATCH_MS);
    await compareStatus(slots, oracle, 1);
    await a.release('load-1');
    await b.acquired('window-1');

    // Window first, then load: the load request waits until the window is released.
    a.acquire('load-2', loadRequest(2));
    await a.queued('load-2');
    await a.stillWaiting('load-2', WAIT_WATCH_MS);
    await compareStatus(slots, oracle, 1);
    await b.release('window-1');
    assert.deepEqual(sorted((await a.acquired('load-2')).slots ?? []), [1, 2]);
    await a.release('load-2');

    // Started together from two processes, in both sending orders: one is admitted, the other
    // waits for its release.
    for (let round = 0; round < 4; round += 1) {
      const windowSide = round % 2 === 0 ? a : b;
      const loadSide = round % 2 === 0 ? b : a;
      const windowId = `together-window-${round}`;
      const loadId = `together-load-${round}`;
      if (round < 2) {
        windowSide.acquire(windowId, windowRequest);
        loadSide.acquire(loadId, loadRequest(1 + (round % 2)));
      } else {
        loadSide.acquire(loadId, loadRequest(1 + (round % 2)));
        windowSide.acquire(windowId, windowRequest);
      }
      await waitUntil(
        () => windowSide.settled(windowId) !== undefined || loadSide.settled(loadId) !== undefined,
        ANSWER_MS,
        'a first admission',
      );
      const windowFirst = windowSide.settled(windowId) !== undefined;
      const first = windowFirst ? windowSide : loadSide;
      const firstId = windowFirst ? windowId : loadId;
      const second = windowFirst ? loadSide : windowSide;
      const secondId = windowFirst ? loadId : windowId;
      await first.acquired(firstId);
      await second.stillWaiting(secondId, 700);
      await first.release(firstId);
      await second.acquired(secondId);
      await second.release(secondId);
    }

    // Started together in one process, in both call orders.
    for (let round = 0; round < 4; round += 1) {
      const window = (): LocalContender =>
        new LocalContender(fx, slots, oracle, `local-window-${round}`, windowRequest);
      const load = (): LocalContender =>
        new LocalContender(fx, slots, oracle, `local-load-${round}`, loadRequest(2));
      const contenders = round % 2 === 0 ? [window(), load()] : [load(), window()];
      await Promise.race(contenders.map((contender) => contender.done));
      const admitted = contenders.filter((contender) => contender.state !== 'waiting');
      assert.equal(admitted.length, 1, `round ${round}: ${oracle.trace.join(' ')}`);
      const first = admitted[0];
      const second = contenders.find((contender) => contender !== first);
      assert.ok(first !== undefined && second !== undefined);
      await first.held();
      await sleep(700);
      second.assertWaiting();
      await first.release();
      await second.held();
      await second.release();
    }

    await compareStatus(slots, oracle, 0);
    oracle.check();
    assert.equal(oracle.windowAdmissions, 9);
    assert.equal(oracle.loadAdmissions, 10);
  },
);

// ---------------------------------------------------------------------------------------------
// 2. N+1 contenders (claim 10).

test(
  'claim 10: of N+1 contenders exactly N are admitted at once and the next waits',
  helperOptions({ timeout: 180000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 3,
      lanes: 1,
      stateDir: 'capacity',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(3);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const holders = await Promise.all(
      ['c1', 'c2', 'c3', 'c4'].map((name) => HolderProcess.start(fx, name, oracle, settings)),
    );
    const before = latencies.length;
    for (const holder of holders) holder.acquire('slot', loadRequest(1));
    await waitUntil(
      () => holders.filter((holder) => holder.settled('slot') !== undefined).length >= 3,
      2 * ANSWER_MS,
      'three admissions',
    );
    await sleep(WAIT_WATCH_MS);
    const admitted = holders.filter((holder) => holder.settled('slot') !== undefined);
    assert.equal(admitted.length, 3, oracle.trace.join(' '));
    for (const holder of admitted) assert.equal(holder.settled('slot')?.event.event, 'acquired');
    assert.deepEqual(
      sorted(admitted.flatMap((holder) => holder.settled('slot')?.event.slots ?? [])),
      [1, 2, 3],
    );
    t.diagnostic(`admission latencies (ms): ${latencies.slice(before).join(', ')}`);
    const next = holders.find((holder) => holder.settled('slot') === undefined);
    assert.ok(next !== undefined);
    await next.queued('slot');
    await compareStatus(slots, oracle, 1);

    const middle = admitted.find((holder) => holder.settled('slot')?.event.slots?.[0] === 2);
    assert.ok(middle !== undefined);
    await middle.release('slot');
    assert.deepEqual((await next.acquired('slot')).slots, [2]);
    for (const holder of holders) if (holder !== middle) await holder.release('slot');
    await compareStatus(slots, oracle, 0);
    oracle.check();
  },
);

// ---------------------------------------------------------------------------------------------
// 3. Arrival order: nobody overtakes (README "Arrival order").

test('claim 10: arrival order, nobody overtakes', helperOptions({ timeout: 360000 }), async (t) => {
  const fx = fixture(t);

  await t.test('a later load that fits waits behind an earlier load that does not', async () => {
    const settings = settingsWith({
      load: 3,
      lanes: 3,
      stateDir: 'arrival-lanes',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(3);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const a = new LocalContender(fx, slots, oracle, 'a', loadRequest(2));
    assert.deepEqual(sorted((await a.held()).slots), [1, 2]);
    const b = new LocalContender(fx, slots, oracle, 'b', loadRequest(2));
    await b.queued();
    const c = new LocalContender(fx, slots, oracle, 'c', loadRequest(1));
    await c.queued();
    await sleep(WAIT_WATCH_MS);
    b.assertWaiting();
    c.assertWaiting();
    await compareStatus(slots, oracle, 2);
    const releasedAt = Date.now();
    await a.release();
    // Overtaking would give c slot 1 and b slots 2 and 3.
    assert.deepEqual(sorted((await b.held()).slots), [1, 2]);
    assert.deepEqual((await c.held()).slots, [3]);
    assert.ok(c.settledAt >= releasedAt);
    await b.release();
    await c.release();
    oracle.check();
  });

  await t.test('a later load that fits waits behind an earlier window request', async () => {
    const settings = settingsWith({
      load: 2,
      lanes: 2,
      stateDir: 'arrival-window',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(2);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const a = new LocalContender(fx, slots, oracle, 'a', loadRequest(1));
    assert.deepEqual((await a.held()).slots, [1]);
    const w = new LocalContender(fx, slots, oracle, 'w', windowRequest);
    await w.queued();
    const c = new LocalContender(fx, slots, oracle, 'c', loadRequest(1));
    await c.queued();
    await sleep(WAIT_WATCH_MS);
    w.assertWaiting();
    c.assertWaiting();
    await compareStatus(slots, oracle, 2);
    await a.release();
    assert.equal((await w.held()).entry, 'window');
    await sleep(700);
    c.assertWaiting();
    const windowReleasedAt = Date.now();
    await w.release();
    assert.deepEqual((await c.held()).slots, [1]);
    assert.ok(c.settledAt >= windowReleasedAt);
    await c.release();
    oracle.check();
  });

  await t.test('an earlier contender stops blocking when its own deadline passes', async () => {
    const settings = settingsWith({
      load: 3,
      lanes: 3,
      stateDir: 'arrival-deadline',
      acquisitionDeadlineMs: 30000,
    });
    const short = settingsWith({ ...settings.slots, acquisitionDeadlineMs: 2000 });
    const oracle = new Oracle(3);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const shortSlots = openSlots({ stateRoot: fx.stateRoot, settings: short });
    const a = new LocalContender(fx, slots, oracle, 'a', loadRequest(2));
    await a.held();
    const b = new LocalContender(fx, shortSlots, oracle, 'b', loadRequest(2));
    await b.queued();
    const c = new LocalContender(fx, slots, oracle, 'c', loadRequest(1));
    assert.equal(await b.refused(2000 + ANSWER_MS), 'deadline_passed');
    const waited = b.settledAt - b.calledAt;
    assert.ok(waited >= 2000 - CLOCK_SLACK_MS, `b was refused after ${waited} ms`);
    assert.deepEqual((await c.held()).slots, [3]);
    const blocked = c.settledAt - b.calledAt;
    assert.ok(blocked >= 2000 - CLOCK_SLACK_MS, `c admitted ${blocked} ms after b arrived`);
    await a.release();
    await c.release();
    oracle.check();
  });

  await t.test('an earlier contender whose wait is aborted leaves the queue', async () => {
    const settings = settingsWith({
      load: 3,
      lanes: 3,
      stateDir: 'arrival-abort',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(3);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const a = new LocalContender(fx, slots, oracle, 'a', loadRequest(2));
    await a.held();
    const b = new LocalContender(fx, slots, oracle, 'b', loadRequest(2));
    await b.queued();
    const c = new LocalContender(fx, slots, oracle, 'c', loadRequest(1));
    await c.queued();
    await sleep(WAIT_WATCH_MS);
    b.assertWaiting();
    c.assertWaiting();
    const abortedAt = Date.now();
    b.abort();
    assert.equal(await b.refused(ANSWER_MS), 'cancelled');
    assert.deepEqual((await c.held()).slots, [3]);
    assert.ok(c.settledAt >= abortedAt);
    await compareStatus(slots, oracle, 0);
    await a.release();
    await c.release();
    oracle.check();
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Holder death and reap (REQ-SLOTS-001, claim 10).

test(
  'claim 10: a dead holder keeps its slot until reap, reap never frees a living holder',
  helperOptions({ timeout: 180000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 2,
      lanes: 2,
      stateDir: 'death',
      acquisitionDeadlineMs: 30000,
    });
    const short = settingsWith({ ...settings.slots, acquisitionDeadlineMs: 1500 });
    const oracle = new Oracle(2);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const shortSlots = openSlots({ stateRoot: fx.stateRoot, settings: short });
    const [doomed, living] = await Promise.all([
      HolderProcess.start(fx, 'doomed', oracle, settings),
      HolderProcess.start(fx, 'living', oracle, settings),
    ]);
    doomed.acquire('hold', loadRequest(1));
    const doomedHold = await doomed.acquired('hold');
    living.acquire('hold', loadRequest(1));
    const livingHold = await living.acquired('hold');
    const livingSlots = livingHold.slots ?? [];
    const freeSlots = [1, 2].filter((slot) => !livingSlots.includes(slot));

    // The holder dies; the waiter stays out until reap runs.
    const waiter = new LocalContender(fx, slots, oracle, 'waiter', loadRequest(1));
    await waiter.queued();
    await doomed.kill();
    await sleep(2500);
    waiter.assertWaiting();
    await compareStatus(slots, oracle, 1);
    const expectedReaped = oracle.reapCalled();
    const report = await slots.reap();
    assert.deepEqual(report.released.map((entry) => entry.acquisition).sort(), expectedReaped);
    const keptLiving = report.kept.find((entry) => entry.acquisition === livingHold.acquisition);
    assert.equal(keptLiving?.reason, 'holder_living');
    assert.deepEqual((await waiter.held()).slots, doomedHold.slots);
    const afterReap = await compareStatus(slots, oracle, 0);
    assert.ok(afterReap.reaped.some((entry) => entry.acquisition === doomedHold.acquisition));

    // N is full with two living holders: reap frees nothing and a further contender stays out.
    oracle.reapCalled();
    const again = await slots.reap();
    assert.deepEqual(again.released, []);
    for (const acquisition of oracle.acquisitions()) {
      const kept = again.kept.find((entry) => entry.acquisition === acquisition);
      assert.equal(kept?.reason, 'holder_living', `reap kept ${acquisition}`);
    }
    const outsider = new LocalContender(fx, shortSlots, oracle, 'outsider', loadRequest(1));
    assert.equal(await outsider.refused(1500 + ANSWER_MS), 'deadline_passed');
    await waiter.release();

    // A waiting contender dies: reap drops it.
    const ghost = await HolderProcess.start(fx, 'ghost', oracle, settings);
    ghost.acquire('wait', loadRequest(2));
    await ghost.queued('wait');
    await ghost.stillWaiting('wait', WAIT_WATCH_MS);
    await compareStatus(slots, oracle, 1);
    await ghost.kill();
    oracle.reapCalled();
    const dropped = await slots.reap();
    assert.deepEqual(
      dropped.released.map((entry) => entry.entry),
      ['waiting'],
      JSON.stringify(dropped),
    );
    await compareStatus(slots, oracle, 0);

    // A waiting contender dies: a later contender that fits is no longer blocked, without reap.
    const blocker = await HolderProcess.start(fx, 'blocker', oracle, settings);
    blocker.acquire('wait', loadRequest(2));
    await blocker.queued('wait');
    const later = new LocalContender(fx, slots, oracle, 'later', loadRequest(1));
    await later.queued();
    await sleep(WAIT_WATCH_MS);
    assert.equal(blocker.settled('wait'), undefined);
    later.assertWaiting();
    const killedAt = Date.now();
    await blocker.kill();
    assert.deepEqual((await later.held()).slots, freeSlots);
    assert.ok(later.settledAt >= killedAt);
    // The dead contender may stay listed until reap drops it.
    await compareStatus(slots, oracle, 0, 1);
    oracle.reapCalled();
    const swept = await slots.reap();
    assert.ok(
      swept.released.every((entry) => entry.entry === 'waiting'),
      JSON.stringify(swept),
    );
    await compareStatus(slots, oracle, 0);
    await later.release();
    await living.release('hold');
    await compareStatus(slots, oracle, 0);

    // A dead window holder keeps the window until reap.
    const keeper = await HolderProcess.start(fx, 'keeper', oracle, settings);
    keeper.acquire('window', windowRequest);
    const keeperHold = await keeper.acquired('window');
    const loadWaiter = new LocalContender(fx, slots, oracle, 'load-waiter', loadRequest(2));
    await loadWaiter.queued();
    await keeper.kill();
    await sleep(WAIT_WATCH_MS);
    loadWaiter.assertWaiting();
    await compareStatus(slots, oracle, 1);
    const expectedWindow = oracle.reapCalled();
    assert.deepEqual(expectedWindow, [keeperHold.acquisition]);
    const windowReport = await slots.reap();
    assert.deepEqual(
      windowReport.released.map((entry) => entry.acquisition),
      expectedWindow,
    );
    assert.deepEqual(sorted((await loadWaiter.held()).slots), [1, 2]);
    await loadWaiter.release();
    await compareStatus(slots, oracle, 0);
    oracle.check();
  },
);

// ---------------------------------------------------------------------------------------------
// 5. Cancellation of a protected run (REQ-SLOTS-003, REQ-SUP-005).

test(
  'claim 10: a protected run ends only through cancel; release is refused while it runs',
  helperOptions({ timeout: 180000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 1,
      lanes: 1,
      stateDir: 'cancel',
      acquisitionDeadlineMs: 30000,
      cancelWaitMs: 20000,
    });
    const oracle = new Oracle(1);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const runner = await HolderProcess.start(fx, 'runner', oracle, settings);
    runner.acquire('hold', loadRequest(1));
    const acquisition = (await runner.acquired('hold')).acquisition ?? '';
    const waiter = new LocalContender(fx, slots, oracle, 'waiter', loadRequest(1));

    const protectedRun = sleeper(fx.work, 'protected');
    const runRef = runner.send('run', { id: 'hold', command: protectedRun.command });
    const pid = await pidFrom(protectedRun.pidFile, 15000);
    assert.ok(isAlive(pid));
    const identity = await startFrom(protectedRun.pidFile, 60000);
    assert.equal(await runner.refusedRelease('hold'), 'run_active');
    await sleep(300);
    assert.equal(lifeOf(identity), 'living', 'the refused release ended the protected run');
    await waiter.queued();
    waiter.assertWaiting();

    const cancelAt = Date.now();
    const cancelled = await slots.cancel(acquisition);
    assert.equal(cancelled.outcome, 'ended', JSON.stringify(cancelled));
    assert.ok(Date.now() - cancelAt < 20000);
    assert.equal(lifeOf(identity), 'ended', 'the protected process outlived its confirmed end');
    const ended = await runner.waitRef(runRef, ANSWER_MS);
    assert.equal(ended.event, 'run_outcome', JSON.stringify(ended));
    assert.equal(ended.outcome?.outcome, 'ended');
    assert.equal(ended.outcome?.cancel, 'requested');

    // The hold stays held after the cancel until its holder releases it.
    await sleep(700);
    waiter.assertWaiting();
    await compareStatus(slots, oracle, 1);
    const asked = await runner.waitRef(runner.send('cancelRequested', { id: 'hold' }), ANSWER_MS);
    assert.equal(asked.value, true);
    const secondRun = sleeper(fx.work, 'second');
    const refusedRun = await runner.waitRef(
      runner.send('run', { id: 'hold', command: secondRun.command }),
      ANSWER_MS,
    );
    assert.equal(refusedRun.event, 'run_refused');
    assert.equal(refusedRun.code, 'cancel_requested');
    await sleep(300);
    assert.equal(existsSync(secondRun.pidFile), false, 'a refused run started its command');

    await runner.release('hold');
    await waiter.held();
    const afterRelease = await slots.cancel(acquisition);
    assert.equal(afterRelease.outcome, 'refused');
    if (afterRelease.outcome === 'refused') assert.equal(afterRelease.reason, 'not_held');
    const unknown = await slots.cancel(randomBytes(16).toString('hex'));
    assert.equal(unknown.outcome, 'refused');
    if (unknown.outcome === 'refused') assert.equal(unknown.reason, 'not_held');
    await waiter.release();
    oracle.check();
  },
);

test(
  'REQ-SUP-005: a run past the runtime limit is cancelled with runtime_limit and reaches a confirmed end',
  helperOptions({ timeout: 120000 }),
  async (t) => {
    const fx = fixture(t);
    // Long enough that the protected process publishes its identity before the limit ends it.
    const limit = 15000;
    const settings = settingsWith({
      load: 1,
      lanes: 1,
      stateDir: 'limit',
      runtimeLimitMs: limit,
      cancelWaitMs: 20000,
    });
    const oracle = new Oracle(1);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const contender = new LocalContender(fx, slots, oracle, 'limited', loadRequest(1));
    const hold = await contender.held();
    assert.ok(hold.deadline >= contender.calledAt + limit - CLOCK_SLACK_MS);
    assert.ok(hold.deadline <= contender.settledAt + limit + CLOCK_SLACK_MS);
    const run = sleeper(fx.work, 'limited');
    const outcome = hold.run(run.command);
    const pid = await pidFrom(run.pidFile, 15000);
    const identity = await startFrom(run.pidFile, 60000);
    assert.equal(lifeOf(identity), 'living', 'the published identity is not the running process');
    const result = await outcome;
    const endedAt = Date.now();
    assert.equal(result.outcome, 'ended', JSON.stringify(result));
    if (result.outcome === 'ended') assert.equal(result.cancel, 'runtime_limit');
    assert.ok(
      endedAt >= hold.deadline - CLOCK_SLACK_MS,
      `ended ${hold.deadline - endedAt} ms early`,
    );
    assert.equal(lifeOf(identity), 'ended', 'the protected process outlived its confirmed end');
    await contender.release();
    oracle.check();
  },
);

// ---------------------------------------------------------------------------------------------
// 6. Refusal codes with their admitted twins.

test(
  'refusals: lanes beyond the configured lanes, window not offered, deadline passed, aborted wait',
  helperOptions({ timeout: 120000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 3,
      lanes: 2,
      exclusive: false,
      stateDir: 'refusals',
      acquisitionDeadlineMs: 30000,
    });
    const deadline = 1000;
    const short = settingsWith({ ...settings.slots, acquisitionDeadlineMs: deadline });
    const oracle = new Oracle(3);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const shortSlots = openSlots({ stateRoot: fx.stateRoot, settings: short });

    const tooWide = new LocalContender(fx, slots, oracle, 'too-wide', loadRequest(3));
    assert.equal(await tooWide.refused(ANSWER_MS), 'invalid_request');
    const widest = new LocalContender(fx, slots, oracle, 'widest', loadRequest(2));
    assert.deepEqual(sorted((await widest.held()).slots), [1, 2]);

    const window = new LocalContender(fx, slots, oracle, 'window', windowRequest);
    assert.equal(await window.refused(ANSWER_MS), 'window_not_offered');

    const last = new LocalContender(fx, slots, oracle, 'last', loadRequest(1));
    assert.deepEqual((await last.held()).slots, [3]);
    const late = new LocalContender(fx, shortSlots, oracle, 'late', loadRequest(1));
    assert.equal(await late.refused(deadline + ANSWER_MS), 'deadline_passed');
    const waited = late.settledAt - late.calledAt;
    assert.ok(waited >= deadline - CLOCK_SLACK_MS, `refused after ${waited} ms`);

    const aborted = new LocalContender(fx, slots, oracle, 'aborted', loadRequest(1));
    await aborted.queued();
    aborted.assertWaiting();
    aborted.abort();
    assert.equal(await aborted.refused(ANSWER_MS), 'cancelled');
    await compareStatus(slots, oracle, 0);

    await last.release();
    const twin = new LocalContender(fx, shortSlots, oracle, 'twin', loadRequest(1));
    assert.deepEqual((await twin.held()).slots, [3]);
    await twin.release();
    await widest.release();
    oracle.check();

    const offered = settingsWith({ load: 3, lanes: 2, stateDir: 'refusals-window' });
    const windowOracle = new Oracle(3);
    const windowSlots = openSlots({ stateRoot: fx.stateRoot, settings: offered });
    const windowTwin = new LocalContender(fx, windowSlots, windowOracle, 'window', windowRequest);
    assert.equal((await windowTwin.held()).entry, 'window');
    await windowTwin.release();
    windowOracle.check();
  },
);

// ---------------------------------------------------------------------------------------------
// 7. Concurrent load and exclusive contenders in four processes (claim 10, REQ-SLOTS-004).

test(
  'claim 10: concurrent load and exclusive contenders in four processes never overlap',
  helperOptions({ timeout: 180000 }),
  async (t) => {
    const fx = fixture(t);
    const settings = settingsWith({
      load: 2,
      lanes: 2,
      stateDir: 'together',
      acquisitionDeadlineMs: 30000,
    });
    const oracle = new Oracle(2);
    const slots = openSlots({ stateRoot: fx.stateRoot, settings });
    const holders = await Promise.all(
      [0, 1, 2, 3].map((index) => HolderProcess.start(fx, `s${index}`, oracle, settings)),
    );
    const cycles = 4;
    const started = Date.now();
    const drive = async (holder: HolderProcess, index: number): Promise<void> => {
      for (let cycle = 0; cycle < cycles; cycle += 1) {
        const id = `cycle-${cycle}`;
        const request =
          (index + cycle) % 4 === 0 ? windowRequest : loadRequest(1 + ((index + cycle) % 2));
        holder.acquire(id, request);
        await holder.acquired(id, 30000);
        await sleep(60 + ((index * 7 + cycle * 13) % 5) * 40);
        await holder.release(id);
      }
    };
    await Promise.all(holders.map((holder, index) => drive(holder, index)));
    t.diagnostic(
      `16 cycles in ${Date.now() - started} ms; most lanes held at once: ${oracle.maxLanes}`,
    );
    await compareStatus(slots, oracle, 0);
    oracle.check();
    assert.equal(oracle.windowAdmissions, 4);
    assert.equal(oracle.loadAdmissions, 12);
  },
);
