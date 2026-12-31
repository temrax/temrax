// The CLI entries on a host that is not personal (REQ-SEC-006). With both clients installed,
// `route`, `review run` and `doctor --probe-profiles` make no subscription call, not even the
// client's authentication check, on an unmarked host outside CI and on a marked host in a CI run.
// Each case has its twin on the marked host outside CI. Every name, model and key is invented.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import type { DoctorReport } from '../src/doctor.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { codexStub } from './support/codex-stub.ts';
import { setup } from './support/review.ts';
import { claudeStub } from './support/stub-cli.ts';
import { CONFIG, gitPath, makeWorld, MODEL, RELEASE } from './support/world.ts';
import type { World } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
const CODEX_MODEL = 'example-gpt-large';

// A repository whose reviewer is the Codex CLI on the subscription.
const CODEX_CONFIG = {
  schemaVersion: 6,
  router: {
    route: 'subscription-only',
    assignments: [{ role: 'reviewer', profiles: ['codex-review'] }],
    maxBudgetUsd: 2,
    timeoutMs: 120000,
  },
  models: [
    { id: 'codex-review', provider: 'openai', family: 'gpt', model: CODEX_MODEL, effort: 'xhigh' },
  ],
  credentials: { names: [] },
  security: { providerData: RELEASE },
};

// Each variable that marks a CI run, as the predicate names them.
const CI_MARKERS: readonly Record<string, string>[] = [
  { CI: 'true' },
  { CI: '1' },
  { GITHUB_ACTIONS: 'true' },
  { GITLAB_CI: 'true' },
  { BUILDKITE: 'true' },
  { JENKINS_URL: 'https://ci.example.invalid/' },
  { TF_BUILD: 'True' },
];

const inCi = (world: World, marker: Record<string, string>): Host => ({
  ...world.host,
  environment: { ...world.host.environment, ...marker },
});

// Both clients installed, each answering as a well-behaved client would.
function clients(world: World) {
  return {
    claude: claudeStub(join(world.root, 'claude'), {
      billing: 'subscription',
      answer: 'VERDICT: APPROVE',
    }),
    codex: codexStub(join(world.root, 'codex'), { answer: 'VERDICT: APPROVE' }),
    codexHome: join(world.root, 'codex-home'),
  };
}

type Clients = ReturnType<typeof clients>;

// Whether a client was asked anything beyond its version: its authentication check comes first.
const subscriptionCalls = (installed: Clients) => ({
  claude: installed.claude.calls().filter((call) => !call.args.includes('--version')).length,
  codex: installed.codex.calls().filter((call) => !call.args.includes('--version')).length,
});

let routeJob = 0;
async function route(
  world: World,
  installed: Clients,
  extra: readonly string[],
  host = world.host,
) {
  routeJob += 1;
  const result = join(world.root, `result-${routeJob}.json`);
  const exit = await run(
    [
      'route',
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--candidate',
      world.candidate,
      '--role',
      'reviewer',
      '--prompt-file',
      world.file(`prompt-${routeJob}.txt`, PROMPT),
      '--result',
      result,
      '--git',
      gitPath(),
      '--claude',
      installed.claude.executable,
      '--codex',
      installed.codex.executable,
      '--codex-home',
      installed.codexHome,
      ...extra,
    ],
    host,
  );
  return { exit, result: parseResult(readFileSync(result, 'utf8')) };
}

const ROUTE_CASES: readonly (readonly [string, unknown, readonly string[]])[] = [
  ['Claude, explicit subscription-only', CONFIG, ['--route', 'subscription-only']],
  ['Claude, caller-derived subscription-only', CONFIG, ['--caller-provider', 'anthropic']],
  ['Codex, explicit subscription-only', CODEX_CONFIG, []],
  [
    'Codex, caller-derived subscription-only',
    CODEX_CONFIG,
    ['--route', 'api-first', '--caller-provider', 'openai'],
  ],
];

for (const [name, config, extra] of ROUTE_CASES)
  test(
    `route on an unmarked host: ${name} is refused before any client call; marked it runs`,
    compiledToyOptions(),
    async (t) => {
      const unmarked = makeWorld(t, { config, personal: null });
      const idle = clients(unmarked);
      const refused = await route(unmarked, idle, extra);
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(refused.result.status, 'blocked');
      assert.equal(
        refused.result.status === 'blocked' && refused.result.cause,
        'subscription_not_personal',
      );
      assert.deepEqual(refused.result.attempts, []);
      assert.deepEqual(subscriptionCalls(idle), { claude: 0, codex: 0 });
      // Twin: the same job on a host marked for both providers.
      const marked = makeWorld(t, { config });
      const used = clients(marked);
      const finished = await route(marked, used, extra);
      assert.equal(finished.exit, EXIT.passed);
      const calls = subscriptionCalls(used);
      assert.ok(calls.claude + calls.codex > 0);
    },
  );

test(
  'route on a marked host in a CI run is refused for every marker of the predicate',
  compiledToyOptions(),
  async (t) => {
    const world = makeWorld(t);
    const installed = clients(world);
    for (const marker of CI_MARKERS) {
      const refused = await route(
        world,
        installed,
        ['--route', 'subscription-only'],
        inCi(world, marker),
      );
      assert.equal(refused.exit, EXIT.jobBlocked, Object.keys(marker)[0]);
      assert.equal(
        refused.result.status === 'blocked' && refused.result.cause,
        'subscription_not_personal',
      );
    }
    assert.deepEqual(subscriptionCalls(installed), { claude: 0, codex: 0 });
    // Twin: the same marked host outside CI.
    const finished = await route(world, installed, ['--route', 'subscription-only']);
    assert.equal(finished.exit, EXIT.passed);
    assert.ok(subscriptionCalls(installed).claude > 0);
  },
);

test(
  'review run on an unmarked host and on a marked host in CI is a blocked job with no client call',
  compiledToyOptions(),
  async (t) => {
    const unmarked = await setup(t, 'VERDICT: APPROVE', { personal: null });
    assert.equal(await run(unmarked.args('run'), unmarked.world.host), EXIT.jobBlocked);
    assert.equal(unmarked.lastLine().status, 'job_blocked');
    assert.equal(unmarked.lastLine().cause, 'subscription_not_personal');
    assert.equal(unmarked.stub.calls().length, 0);
    const marked = await setup(t, 'VERDICT: APPROVE');
    const ci = inCi(marked.world, { CI: 'true' });
    assert.equal(await run(marked.args('run'), ci), EXIT.jobBlocked);
    assert.equal(marked.lastLine().cause, 'subscription_not_personal');
    assert.equal(marked.stub.calls().length, 0);
    // Twin: the marked host outside CI runs the round.
    assert.equal(await run(marked.args('run'), marked.world.host), EXIT.passed);
    assert.ok(marked.stub.calls().some((call) => call.args.includes('auth')));
  },
);

function doctorArgs(installed: Clients): string[] {
  return [
    'doctor',
    '--claude',
    installed.claude.executable,
    '--claude-model',
    MODEL,
    '--claude-effort',
    'high',
    '--codex',
    installed.codex.executable,
    '--codex-home',
    installed.codexHome,
    '--codex-model',
    CODEX_MODEL,
    '--codex-effort',
    'xhigh',
    '--probe-profiles',
  ];
}

const report = (world: World) => JSON.parse(world.lines.at(-1)!) as DoctorReport;
const checkOf = (doctorReport: DoctorReport, id: string) =>
  doctorReport.checks.find((entry) => entry.id === id);

test(
  'doctor --probe-profiles runs no subscription probe on an unmarked host or in CI, and names the state',
  compiledToyOptions(),
  async (t) => {
    for (const [name, world, host, state] of (() => {
      const unmarked = makeWorld(t, { personal: null });
      const marked = makeWorld(t);
      return [
        ['unmarked', unmarked, unmarked.host, 'unmarked'],
        ['marked in CI', marked, inCi(marked, { GITHUB_ACTIONS: 'true' }), 'ci'],
      ] as const;
    })()) {
      const installed = clients(world);
      await run(doctorArgs(installed), host);
      const result = report(world);
      assert.equal(checkOf(result, 'host.personal')?.detail.state, state, name);
      for (const id of ['profile.claude.native', 'profile.codex.native']) {
        assert.equal(checkOf(result, id)?.status, 'blocked', `${name} ${id}`);
        assert.equal(checkOf(result, id)?.reason, 'subscription_not_personal', `${name} ${id}`);
      }
      // Positive control: the clients answered their version, so no call was merely unreachable.
      assert.equal(checkOf(result, 'client.claude')?.status, 'passed', name);
      assert.equal(checkOf(result, 'client.codex')?.status, 'passed', name);
      assert.deepEqual(subscriptionCalls(installed), { claude: 0, codex: 0 }, name);
      assert.equal(result.jobRecord, null, name);
    }
    // Twin: the marked host outside CI runs both probes, each starting with the client's
    // authentication check.
    const marked = makeWorld(t);
    const installed = clients(marked);
    await run(doctorArgs(installed), marked.host);
    const result = report(marked);
    assert.equal(checkOf(result, 'host.personal')?.detail.state, 'marked');
    assert.notEqual(checkOf(result, 'profile.claude.native')?.reason, 'subscription_not_personal');
    assert.notEqual(checkOf(result, 'profile.codex.native')?.reason, 'subscription_not_personal');
    assert.ok(installed.claude.calls().some((call) => call.args.includes('auth')));
    assert.ok(installed.codex.calls().some((call) => call.args.includes('login')));
  },
);
