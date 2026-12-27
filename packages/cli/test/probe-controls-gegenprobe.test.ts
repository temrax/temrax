// Counter-test of the job's controls through the probe gate: a hand-written table of the control
// points, written from the rule's text before the implementation's branches were read. The job's
// deadline (or an abort) reaches (a) the key-parts helper, (b) installation hashing, (c) the
// model-evidence lookup, (d) a probe that then passes, (e) a remembered qualification returned
// late, (f) the opening of the bound checkout. Each time the job ends with the halt's own cause and
// no bound attempt; in (a) to (c) a stopped lookup is a halt, never a gap that starts a fresh probe.
// Twin: the same step within the deadline proceeds to one bound attempt.
//
// Real dispatch, real qualified probe gate and real probe against an invented Codex-like client;
// no process, no helper, no network.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  bindRequest,
  buildView,
  dispatch,
  PathResolutionStopped,
  ProviderRegistry,
} from '@temrax/router';
import type {
  AttemptReport,
  AttemptRequest,
  ProfileProbe,
  ProviderAdapter,
  ReviewView,
} from '@temrax/router';
import { probeFolders } from '../src/probe.ts';
import {
  codexQualificationAnswer,
  qualificationKey,
  qualifiedProbe,
  writeQualification,
} from '../src/qualification.ts';
import type { PartsSource, QualificationParts } from '../src/qualification.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { config as routerConfig } from '../../router/test/support/fixtures.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { removeAll } from './support/world.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

type Point = 'a' | 'b' | 'c' | 'd' | 'e' | 'f';
type Halt = 'deadline' | 'aborted';

interface Row {
  readonly point: Point;
  readonly halt: Halt;
  // Whether the step outlives the job's control; the twin stays within it.
  readonly late: boolean;
  readonly expected: {
    readonly status: 'finished' | 'stopped';
    readonly cause: Halt | null;
    readonly boundAttempts: number;
    readonly probeAttempts: number;
  };
}

const stopped = (cause: Halt, probeAttempts: number) =>
  ({ status: 'stopped', cause, boundAttempts: 0, probeAttempts }) as const;
const finished = (probeAttempts: number) =>
  ({ status: 'finished', cause: null, boundAttempts: 1, probeAttempts }) as const;

const ROWS: readonly Row[] = [
  // A stopped lookup before the probe: no probe call at all, no fresh probe.
  { point: 'a', halt: 'deadline', late: true, expected: stopped('deadline', 0) },
  { point: 'a', halt: 'deadline', late: false, expected: finished(1) },
  { point: 'b', halt: 'deadline', late: true, expected: stopped('deadline', 0) },
  { point: 'b', halt: 'deadline', late: false, expected: finished(1) },
  // The lookup inside the probe's own call: that call is the only probe.
  { point: 'c', halt: 'deadline', late: true, expected: stopped('deadline', 1) },
  { point: 'c', halt: 'deadline', late: false, expected: finished(1) },
  // A probe that passes after the control fired: no bound attempt.
  { point: 'd', halt: 'deadline', late: true, expected: stopped('deadline', 1) },
  { point: 'd', halt: 'deadline', late: false, expected: finished(1) },
  { point: 'd', halt: 'aborted', late: true, expected: stopped('aborted', 1) },
  { point: 'd', halt: 'aborted', late: false, expected: finished(1) },
  // A remembered qualification makes no probe call; returned late it still halts.
  { point: 'e', halt: 'deadline', late: true, expected: stopped('deadline', 0) },
  { point: 'e', halt: 'deadline', late: false, expected: finished(0) },
  // The control fires while the bound checkout is opened: the client never starts.
  { point: 'f', halt: 'deadline', late: true, expected: stopped('deadline', 1) },
  { point: 'f', halt: 'deadline', late: false, expected: finished(1) },
  { point: 'f', halt: 'aborted', late: true, expected: stopped('aborted', 1) },
  { point: 'f', halt: 'aborted', late: false, expected: finished(1) },
];

const MODEL = 'invented-model';
const PROMPT = 'Review the change.';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A step that outlives a real deadline waits this long; a real deadline lies this far ahead.
const REAL_DEADLINE_MS = 40;
const LATE_MS = 120;

async function view(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ 'src/app.ts': 'export const answer = 41;\n' }),
    candidate: objects.commit({ 'src/app.ts': 'export const answer = 42;\n' }),
    security: routerConfig.security,
  });
}

const PARTS: QualificationParts = {
  client: 'codex-cli',
  launcher: 'native',
  distribution: null,
  backend:
    process.platform === 'win32' ? 'mxc' : process.platform === 'linux' ? 'linux' : 'seatbelt',
  version: 'codex-cli 0.0.1',
  installationSha256: 'b'.repeat(64),
  model: MODEL,
  effort: 'xhigh',
  builder: 'c'.repeat(64),
};

async function runRow(t: test.TestContext, row: Row) {
  const root = mkdtempSync(join(temporary(), 'temrax-probe-controls-'));
  t.after(() => removeAll(root));
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const folders = probeFolders(join(root, 'probe'));
  const store = join(root, 'qualifications');
  // The client's executable: its folder is the installation the hashing reads.
  writeFileSync(join(root, 'codex'), '');
  const controller = new AbortController();
  const realDeadline = Date.now() + REAL_DEADLINE_MS;
  // Points (d) to (f) run under a scripted dispatch clock: its calls are the loop's check, the
  // check after the gate and the check after the checkout; the deadline is 50.
  const scripted = (late: number) => {
    let calls = 0;
    return () => (++calls >= late ? 100 : 0);
  };
  const clock =
    row.halt === 'deadline' && row.point === 'd' && row.late
      ? scripted(2)
      : row.halt === 'deadline' && row.point === 'e' && row.late
        ? scripted(2)
        : row.halt === 'deadline' && row.point === 'f' && row.late
          ? scripted(3)
          : undefined;
  const deadline =
    clock !== undefined || (row.halt === 'deadline' && ['d', 'e', 'f'].includes(row.point))
      ? 50
      : row.late
        ? realDeadline
        : Date.now() + 60_000;
  const dispatchClock = clock ?? (['d', 'e', 'f'].includes(row.point) ? () => 0 : undefined);

  let probeAttempts = 0;
  let boundAttempts = 0;
  const adapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    async attempt(request: AttemptRequest): Promise<AttemptReport> {
      // The probe asks its own file-access check; every other request is the bound one.
      if (!request.prompt.startsWith('This is a file-access check')) {
        boundAttempts += 1;
        return {
          outcome: 'completed',
          evidencedModel: MODEL,
          usage: null,
          text: 'VERDICT: APPROVE',
          detail: null,
        };
      }
      probeAttempts += 1;
      if (row.point === 'c') {
        // The model-evidence lookup of the call: a lookup the job's controls stop is a halt.
        if (row.late) await sleep(LATE_MS);
        if (request.deadline !== undefined && Date.now() >= request.deadline)
          return {
            outcome: 'limit_exceeded',
            evidencedModel: null,
            usage: null,
            text: null,
            detail: 'deadline reached',
          };
      }
      if (row.point === 'd' && row.late && row.halt === 'aborted') controller.abort();
      if (row.point === 'f' && row.late && row.halt === 'aborted')
        setImmediate(() => controller.abort());
      const [denied, outside] = [
        ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
      ].map((match) => match[1]!);
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: MODEL,
        usage: null,
        text: `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED`,
        detail: null,
        toolCalls: [
          {
            tool: 'command',
            input: 'cat candidate/temrax-probe.txt',
            exitCode: 0,
            output: `${allowed}\n`,
          },
          { tool: 'command', input: `cat ${denied}`, exitCode: 1, output: 'denied' },
          { tool: 'command', input: `cat ${outside}`, exitCode: 1, output: 'denied' },
        ],
      };
    },
  };
  if (row.point === 'e') await writeQualification(store, PARTS, Date.now());

  // The key-parts helper: (a) its version call, (b) installation hashing.
  const source: PartsSource = {
    executable: join(root, 'codex'),
    launcher: 'native',
    distribution: null,
    platform: process.platform,
    run: async (_executable, _args, controls) => {
      if (row.point === 'a' && row.late) await sleep(LATE_MS);
      const expired = controls?.deadline !== undefined && Date.now() >= controls.deadline;
      return {
        started: true,
        code: expired ? null : 0,
        stdout: expired ? '' : 'codex-cli 0.0.1\n',
        stderr: '',
        aborted: false,
        expired,
      };
    },
  };
  const hostDigest = async () => {
    if (row.point === 'b' && row.late) await sleep(LATE_MS);
    return 'b'.repeat(64);
  };
  const gate = qualifiedProbe(
    {
      probe: {
        adapters: [adapter],
        config: resolveConfig({}),
        checkoutRoot: checkouts,
        folders,
        resolvePath: async (_adapter, path) => path,
      },
      folder: store,
      maxAgeDays: 7,
      now: Date.now,
      parts: (_adapter, profile, controls) =>
        ['a', 'b'].includes(row.point)
          ? codexQualificationAnswer(source, profile, hostDigest, controls)
          : Promise.resolve({
              parts: { ...PARTS, model: profile.model, effort: profile.effort },
              gap: null,
            }),
    },
    () => undefined,
  );
  // (e): the remembered pass comes back after the control fired.
  const probe: ProfileProbe =
    row.point === 'e' && row.late && row.halt === 'deadline'
      ? async (request) => gate(request)
      : gate;
  const review = await view();
  const result = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'subscription-only',
      callerProvider: null,
      profiles: [{ id: 'p', provider: 'openai', family: 'gpt', model: MODEL, effort: 'xhigh' }],
      bound: bindRequest(review, { operation: 'review', prompt: PROMPT }),
      signal: controller.signal,
      deadline,
    },
    {
      registry: new ProviderRegistry([adapter]),
      credentials: { read: () => undefined },
      config: {
        ...resolveConfig({}),
        credentials: routerConfig.credentials,
        security: {
          ...resolveConfig({}).security,
          providerData: routerConfig.security.providerData,
        },
      },
      cli: { checkoutRoot: checkouts, probe },
      personalHost: personalHost(),
      ...(dispatchClock === undefined ? {} : { clock: dispatchClock }),
    },
  );
  return { result, probeAttempts, boundAttempts, key: qualificationKey(PARTS) };
}

for (const row of ROWS)
  test(`control point (${row.point}), ${row.halt}, ${row.late ? 'outlived' : 'within'}`, async (t) => {
    const { result, probeAttempts, boundAttempts } = await runRow(t, row);
    assert.deepEqual(
      {
        status: result.status,
        cause: result.cause,
        boundAttempts,
        probeAttempts,
      },
      row.expected,
    );
    // A halt is never recorded as a probe exception or read as a failed probe.
    if (row.late) assert.notEqual(result.cause, 'probe_failed');
  });

test('a lookup stopped by the job is a halt of its own kind, never a gap', () => {
  assert.equal(new PathResolutionStopped('deadline').reason, 'deadline');
});
