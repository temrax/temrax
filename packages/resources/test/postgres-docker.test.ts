import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LeaseOutcome, ResourceAdapter } from '@temrax/core/execution';
import { postgresDockerAdapter } from '@temrax/resources/postgres-docker';
import {
  containerAnswers,
  dockerArgs,
  dockerEnvironment,
  fitOf,
  readVersion,
} from '../src/docker.ts';
import {
  builderLock,
  endScript,
  leaseScript,
  probeScript,
  readAnswer,
  scramVerifier,
  statusScript,
} from '../src/postgres.ts';
import {
  FakeDocker,
  containerId,
  holder,
  inspectWith,
  password,
  recorded,
  resource,
  type Answer,
} from './support/fake-docker.ts';

const docker = process.platform === 'win32' ? 'C:\\toy\\docker.exe' : '/toy/bin/docker';
const cwd = process.platform === 'win32' ? 'C:\\toy' : '/toy';
const sourceEnv = {
  PATH: '/toy/bin',
  HOME: '/toy/home',
  DOCKER_HOST: 'unix:///toy/docker.sock',
  TOY_TOKEN: 'toy-token-never-passed',
  DOCKER_API_VERSION: '1.99',
};
function adapter(fake: FakeDocker, clock?: () => number): ResourceAdapter {
  return postgresDockerAdapter({
    docker,
    cwd,
    environment: sourceEnv,
    execution: fake.execution,
    pollMs: 1,
    endWaitMs: 60000,
    ...(clock ? { clock } : {}),
  });
}
const later = () => Date.now() + 60000;
const lease = (a: ResourceAdapter, digit = 'a') =>
  a.lease({ resource, holder: holder(digit), deadline: later() });
const allowed = (id = containerId, digit = 'a') => [
  dockerArgs.version(),
  dockerArgs.list(resource),
  dockerArgs.inspect(id),
  dockerArgs.create(resource),
  dockerArgs.start(id),
  dockerArgs.ready(id),
  dockerArgs.psql(id, 'temrax-' + digit.repeat(32)),
  dockerArgs.psql(id, 'temrax-status'),
];
function onlyAllowed(fake: FakeDocker, digits = ['a']) {
  const vectors = digits.flatMap((digit) => allowed(containerId, digit)).map((v) => v.join('\0'));
  for (const call of fake.calls) {
    assert.ok(vectors.includes(call.args.join('\0')), call.args.join(' '));
    assert.equal(call.executable, docker);
    assert.equal(call.cwd, cwd);
  }
}

test('lease creates the shared container once, waits until it is ready and clones a database', async () => {
  const fake = new FakeDocker();
  fake.listed = null;
  fake.ready = [{ code: 2 }, { code: 1 }, { code: 0 }];
  const outcome = await lease(adapter(fake));
  const name = 'temrax_l_' + 'a'.repeat(32);
  const role = 'temrax_r_' + 'a'.repeat(32);
  assert.equal(outcome.outcome, 'leased');
  const environment = outcome.outcome === 'leased' ? outcome.environment : {};
  const secret = environment.PGPASSWORD!;
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.deepEqual(outcome, {
    outcome: 'leased',
    lease: name,
    environment: {
      PGHOST: '127.0.0.1',
      PGPORT: '25432',
      PGDATABASE: name,
      PGUSER: role,
      PGPASSWORD: secret,
      DATABASE_URL: environment.DATABASE_URL,
    },
  });
  const url = new URL(environment.DATABASE_URL!);
  assert.deepEqual(
    [url.protocol, url.username, url.password, url.hostname, url.port, url.pathname],
    ['postgresql:', role, secret, '127.0.0.1', '25432', '/' + name],
  );
  assert.equal(fake.created, 1);
  assert.equal(fake.started, 0);
  onlyAllowed(fake);
  const create = fake.calls.find((call) => call.args[1] === 'run')!;
  const superuser = create.env.POSTGRES_PASSWORD!;
  assert.match(superuser, /^[0-9a-f]{64}$/);
  assert.notEqual(superuser, secret);
  assert.deepEqual(create.sensitiveValues, [superuser]);
  for (const call of fake.calls) {
    assert.equal(call.lane, 'holder-' + 'a'.repeat(32));
    assert.equal(call.env.DOCKER_API_VERSION, '1.44');
    assert.equal(Object.hasOwn(call.env, 'TOY_TOKEN'), false);
    for (const value of [superuser, secret, password]) {
      assert.ok(!call.args.some((arg) => arg.includes(value)));
      assert.ok(!call.input.includes(value));
    }
  }
  // The recorded superuser password of the container never reaches a holder.
  assert.ok(!JSON.stringify(outcome).includes(password));
  const scripts = fake.calls.filter((call) => call.args.includes('psql')).map((call) => call.input);
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0]!.includes(`'operation', 'probe'`));

  // The clone is closed to connections until everyone but its owner is shut out.
  const clone = scripts[1]!.indexOf(
    `CREATE DATABASE ${name} TEMPLATE temrax_template_1 OWNER ${role} ALLOW_CONNECTIONS false;`,
  );
  const revoke = scripts[1]!.indexOf(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC;`);
  const open = scripts[1]!.indexOf(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true;`);
  assert.ok(clone >= 0 && clone < revoke && revoke < open, scripts[1]);
  assert.ok(scripts[1]!.includes('NOSUPERUSER NOCREATEDB NOCREATEROLE'));
  assert.ok(scripts[1]!.includes(`PASSWORD 'SCRAM-SHA-256$4096:`));
  assert.ok(scripts[1]!.includes('pg_advisory_lock('));
});

test('every Docker call is one of the built argument vectors; nothing is passed through', async () => {
  const fake = new FakeDocker();
  const a = adapter(fake);
  await lease(a);
  await a.status(resource);
  await a.release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32));
  await a.cancel(resource, holder('a'));
  await a.reap(resource, holder('a'), null);
  onlyAllowed(fake);
  assert.deepEqual(dockerArgs.create(resource), [
    'container',
    'run',
    '--detach',
    '--name',
    'toy-postgres',
    '--label',
    'temrax.provider=postgres-docker',
    '--label',
    'temrax.adapter=1',
    '--publish',
    '127.0.0.1:25432:5432',
    '--env',
    'POSTGRES_PASSWORD',
    '--',
    'postgres:18.4',
  ]);
  for (const bad of [
    { ...resource, container: '-rm' },
    { ...resource, container: 'x' },
    { ...resource, image: '--privileged' },
    { ...resource, image: 'Postgres' },
    { ...resource, port: 0 },
    { ...resource, port: 65536 },
    { ...resource, port: 1.5 },
  ])
    assert.throws(() => dockerArgs.create(bad), /invalid-resource/, JSON.stringify(bad));
  assert.throws(() => dockerArgs.inspect('toy'), /invalid-container-id/);
  assert.throws(() => dockerArgs.psql(containerId, 'temrax-x'), /invalid-application-name/);
  assert.deepEqual(Object.keys(dockerEnvironment(sourceEnv, 'linux')).sort(), [
    'DOCKER_API_VERSION',
    'DOCKER_HOST',
    'HOME',
    'PATH',
  ]);
  assert.equal(dockerEnvironment({ Path: 'C:\\toy' }, 'win32').Path, 'C:\\toy');
  assert.equal(Object.hasOwn(dockerEnvironment({ Path: '/toy' }, 'linux'), 'Path'), false);
});

test('a foreign container is never started, changed or removed: lease refuses conflict', async () => {
  for (const change of [
    (v: any) => (v.Config.Image = 'postgres:17'),
    (v: any) => delete v.Config.Labels['temrax.provider'],
    (v: any) => (v.Config.Labels['temrax.adapter'] = '2'),
    (v: any) => (v.Config.Labels = null),
    (v: any) => (v.HostConfig.PortBindings['5432/tcp'][0].HostPort = '25433'),
    (v: any) => (v.HostConfig.PortBindings['5432/tcp'][0].HostIp = '0.0.0.0'),
    (v: any) => v.HostConfig.PortBindings['5432/tcp'].push({ HostIp: '::1', HostPort: '25432' }),
    (v: any) => (v.HostConfig.PortBindings['5433/tcp'] = []),
    (v: any) => (v.HostConfig.PortBindings = null),
    (v: any) => v.Config.Env.push('POSTGRES_USER=toy'),
    (v: any) => v.Config.Env.push('POSTGRES_PASSWORD=' + 'ab'.repeat(32)),
    (v: any) => (v.Config.Env[0] = 'POSTGRES_PASSWORD=toy'),
  ]) {
    const fake = new FakeDocker();
    fake.inspected = inspectWith(change);
    assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason: 'conflict' });
    assert.deepEqual(
      fake.calls.map((call) => (call.args[0] === 'version' ? 'version' : call.args[1])),
      ['version', 'ls', 'inspect'],
      String(change),
    );
  }
});

test('a stopped own container is started, never recreated; other states refuse unavailable', async () => {
  for (const state of ['exited', 'created']) {
    const fake = new FakeDocker();
    fake.inspected = inspectWith((v) => (v.State.Status = state));
    assert.equal((await lease(adapter(fake))).outcome, 'leased');
    assert.equal(fake.started, 1);
    assert.equal(fake.created, 0);
  }
  for (const state of ['paused', 'restarting', 'removing', 'dead']) {
    const fake = new FakeDocker();
    fake.inspected = inspectWith((v) => (v.State.Status = state));
    assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason: 'unavailable' });
    assert.equal(fake.started + fake.created, 0);
  }
});

test('a container another caller creates or starts at the same moment is judged by what Docker shows', async () => {
  const exited = inspectWith((v) => (v.State.Status = 'exited'));
  const created = inspectWith((v) => (v.State.Status = 'created'));
  // This caller's start fails because another caller starts it: the container runs afterwards.
  const raced = new FakeDocker();
  raced.inspected = created;
  raced.startCode = 1;
  raced.startRuns = false;
  raced.inspections = [created, created, created];
  const racedLease = lease(adapter(raced));
  setTimeout(() => (raced.inspected = recorded.inspect), 5);
  assert.equal((await racedLease).outcome, 'leased');
  assert.equal(raced.started, 1);
  assert.equal(raced.created, 0);
  // A start that fails and a container that stays stopped refuse after a bounded wait.
  const stuck = new FakeDocker();
  stuck.inspected = exited;
  stuck.startCode = 1;
  stuck.startRuns = false;
  assert.deepEqual(await lease(adapter(stuck)), { outcome: 'refused', reason: 'unavailable' });
  assert.equal(stuck.started, 1);
  // A creation refused because another caller created the container first: that one is used.
  const second = new FakeDocker();
  second.listed = null;
  second.inspections = [created];
  assert.equal((await lease(adapter(second))).outcome, 'leased');
  assert.deepEqual([second.created, second.started], [1, 1]);
  // A creation refused while another caller's container is not yet listed: it is waited for.
  const late = new FakeDocker();
  late.listed = null;
  const lateExecution = late.execution;
  late.execution = (lane) => async (command) => {
    const result = await lateExecution(lane)(command);
    if (command.args[1] === 'run') {
      late.listed = null;
      setTimeout(() => (late.listed = recorded.list), 5);
      return { ...result, code: 125 };
    }
    return result;
  };
  assert.equal((await lease(adapter(late))).outcome, 'leased');
  assert.equal(late.created, 1);
  // A creation that leaves no container refuses after a bounded wait; nothing is created twice.
  const failed = new FakeDocker();
  failed.listed = null;
  const execution = failed.execution;
  failed.execution = (lane) => async (command) => {
    const result = await execution(lane)(command);
    if (command.args[1] === 'run') failed.listed = null;
    return result;
  };
  assert.deepEqual(await lease(adapter(failed)), { outcome: 'refused', reason: 'unavailable' });
  assert.equal(failed.created, 1);
});

test('claim 8: Docker answers are read exactly; anything unknown never leases', async () => {
  const version = JSON.parse(recorded.version);
  const cases: [Partial<FakeDocker> & { psqlAnswer?: Answer }, string][] = [
    [{ version: { code: 1, stdout: recorded.version } }, 'unavailable'],
    [
      {
        version: {
          code: 0,
          stdout:
            JSON.stringify({ ...version, Client: { ...version.Client, ApiVersion: '1.45' } }) +
            '\n',
        },
      },
      'tool_failed',
    ],
    [
      {
        version: {
          code: 0,
          stdout:
            JSON.stringify({ ...version, Client: { ...version.Client, ApiVersion: '1.44.0' } }) +
            '\n',
        },
      },
      'tool_failed',
    ],
    [
      {
        version: {
          code: 0,
          stdout:
            JSON.stringify({ ...version, Server: { ...version.Server, Os: 'windows' } }) + '\n',
        },
      },
      'unavailable',
    ],
    [
      { version: { code: 0, stdout: JSON.stringify({ ...version, Server: null }) + '\n' } },
      'tool_failed',
    ],
    [{ version: { code: 0, stdout: recorded.version.trimEnd() } }, 'tool_failed'],
    [{ version: { code: 0, stdout: recorded.version + recorded.version } }, 'tool_failed'],
    [{ version: { code: 0, stdout: recorded.version + '\n' } }, 'tool_failed'],
    [{ version: { code: 0, stdout: recorded.version, confirmedEnd: false } }, 'tool_failed'],
    [{ version: { code: 0, stdout: '{"Client":' } }, 'tool_failed'],
    [{ listed: '{"ID":"toy","Names":"toy-postgres"}\n' }, 'tool_failed'],
    [{ listed: recorded.list.trimEnd() }, 'tool_failed'],
    [{ listed: recorded.list + recorded.list }, 'tool_failed'],
    [{ inspected: '[' + recorded.inspect.trimEnd() + ']\n' }, 'tool_failed'],
    [{ inspected: inspectWith((v) => (v.Id = 'ab'.repeat(32))) }, 'tool_failed'],
    [{ inspected: inspectWith((v) => (v.Config.Env = 'POSTGRES_PASSWORD')) }, 'tool_failed'],
    [{ inspected: inspectWith((v) => (v.State.Status = 1)) }, 'tool_failed'],
    [{ ready: [{ code: 3 }] }, 'tool_failed'],
    [{ ready: [{ code: 127 }] }, 'tool_failed'],
  ];
  for (const [change, reason] of cases) {
    const fake = new FakeDocker();
    Object.assign(fake, change);
    assert.deepEqual(
      await lease(adapter(fake)),
      { outcome: 'refused', reason },
      JSON.stringify(change).slice(0, 160),
    );
  }
  // PostgreSQL's answers: the probe's and the lease script's, each read exactly.
  const twice = (text: string, member: string) => text.replace('}', `, ${member}}`);
  const psqlCases: [Answer, Answer, string][] = [
    [{ code: 0, stdout: recorded.probeLeased }, { code: 0, stdout: recorded.lease }, 'conflict'],
    [{ code: 3 }, { code: 0, stdout: recorded.lease }, 'tool_failed'],
    [
      { code: 0, stdout: recorded.probe.replace('false', '0') },
      { code: 0, stdout: recorded.lease },
      'tool_failed',
    ],
    [
      { code: 0, stdout: twice(recorded.probeLeased, '"leased" : false') },
      { code: 0, stdout: recorded.lease },
      'tool_failed',
    ],
    [{ code: 0, stdout: recorded.probe }, { code: 3 }, 'tool_failed'],
    [
      { code: 0, stdout: recorded.probe },
      { code: 0, stdout: recorded.lease.replace('temrax-postgres-1', 'temrax-postgres-2') },
      'tool_failed',
    ],
    [
      { code: 0, stdout: recorded.probe },
      { code: 0, stdout: twice(recorded.lease, '"extra" : 1') },
      'tool_failed',
    ],
    [
      { code: 0, stdout: recorded.probe },
      { code: 0, stdout: twice(recorded.lease, '"same" : true') },
      'tool_failed',
    ],
    [
      { code: 0, stdout: recorded.probe },
      { code: 0, stdout: recorded.lease.replace('"built" : true', '"built" : 1') },
      'tool_failed',
    ],
    [
      { code: 0, stdout: recorded.probe },
      { code: 0, stdout: recorded.lease + recorded.lease },
      'tool_failed',
    ],
    [{ code: 0, stdout: recorded.probe }, { code: 0, stdout: recorded.release }, 'tool_failed'],
  ];
  for (const [probe, leased, reason] of psqlCases) {
    const fake = new FakeDocker();
    fake.psql = answering(probe, leased);
    assert.deepEqual(
      await lease(adapter(fake)),
      { outcome: 'refused', reason },
      JSON.stringify([probe, leased]).slice(0, 200),
    );
  }
  // Another container the name filter lists is not it: creation follows.
  const fake = new FakeDocker();
  fake.listed = recorded.list.replace(containerId, 'fedcba9876543210'.repeat(4));
  assert.equal((await lease(adapter(fake))).outcome, 'leased');
  assert.equal(fake.created, 1);
});

/** Answers the probe, the lease script and the reap script; records each script. */
function answering(
  probe: Answer,
  leased: Answer,
  reaped: Answer = { code: 0, stdout: recorded.reap },
) {
  const scripts: string[] = [];
  const respond = (input: string): Answer => {
    scripts.push(input);
    if (input.includes(`'operation', 'probe'`)) return probe;
    if (input.includes(`'operation', 'reap'`)) return reaped;
    return leased;
  };
  return Object.assign(respond, { scripts });
}
const kinds = (scripts: readonly string[]) =>
  scripts.map((script) => /'operation', '([a-z]+)'/u.exec(script)![1]);

test('a clone that differs from its template is removed and refused', async () => {
  const fake = new FakeDocker();
  const respond = answering(
    { code: 0, stdout: recorded.probe },
    { code: 0, stdout: recorded.lease.replace('"same" : true', '"same" : false') },
  );
  fake.psql = respond;
  assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason: 'conflict' });
  assert.deepEqual(kinds(respond.scripts), ['probe', 'lease', 'reap']);
  assert.ok(respond.scripts[2]!.includes('DROP DATABASE IF EXISTS temrax_l_' + 'a'.repeat(32)));
  assert.ok(respond.scripts[2]!.includes('DROP ROLE IF EXISTS temrax_r_' + 'a'.repeat(32)));
});

test('only what a lease made is removed: a failed lease reaps, an earlier lease is kept', async () => {
  const probe: Answer = { code: 0, stdout: recorded.probe };
  // After the probe found no lease of the holder, a failed or unknown lease script is reaped.
  for (const [leased, reason] of [
    [{ code: 3 }, 'tool_failed'],
    [{ code: null, started: false, expired: true }, 'deadline_passed'],
    [{ code: 0, stdout: 'toy\n' }, 'tool_failed'],
  ] as const) {
    const fake = new FakeDocker();
    const respond = answering(probe, leased);
    fake.psql = respond;
    assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason });
    assert.deepEqual(kinds(respond.scripts), ['probe', 'lease', 'reap'], JSON.stringify(leased));
  }
  // An existing lease, or a probe that failed or whose answer is unknown: nothing is removed.
  for (const [answer, reason] of [
    [{ code: 0, stdout: recorded.probeLeased }, 'conflict'],
    [{ code: 3 }, 'tool_failed'],
    [{ code: null, started: false, expired: true }, 'deadline_passed'],
    [{ code: 0, stdout: 'toy\n' }, 'tool_failed'],
  ] as const) {
    const fake = new FakeDocker();
    const respond = answering(answer, { code: 0, stdout: recorded.lease });
    fake.psql = respond;
    assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason });
    assert.deepEqual(kinds(respond.scripts), ['probe'], JSON.stringify(answer));
  }
  // Leftovers of an earlier attempt of the holder are reaped before the lease script.
  const leftover = {
    code: 0,
    stdout: recorded.probe.replace('"leftover" : false', '"leftover" : true'),
  };
  const cleaned = new FakeDocker();
  const respond = answering(leftover, { code: 0, stdout: recorded.lease });
  cleaned.psql = respond;
  assert.equal((await lease(adapter(cleaned))).outcome, 'leased');
  assert.deepEqual(kinds(respond.scripts), ['probe', 'reap', 'lease']);
  // Leftovers that do not go refuse before the lease script, and are not reaped twice.
  const stuck = new FakeDocker();
  const stuckRespond = answering(
    leftover,
    { code: 0, stdout: recorded.lease },
    {
      code: 0,
      stdout: recorded.reap.replace('"roles" : 0', '"roles" : 1'),
    },
  );
  stuck.psql = stuckRespond;
  assert.deepEqual(await lease(adapter(stuck)), { outcome: 'refused', reason: 'tool_failed' });
  assert.deepEqual(kinds(stuckRespond.scripts), ['probe', 'reap']);
  // Before any script ran nothing was made, so nothing is reaped.
  const early = new FakeDocker();
  early.ready = [{ code: 3 }];
  assert.deepEqual(await lease(adapter(early)), { outcome: 'refused', reason: 'tool_failed' });
  assert.ok(!early.calls.some((call) => call.args.includes('psql')));
});

test('two leases of one holder at once: the second waits, finds the first and removes nothing', async () => {
  const fake = new FakeDocker();
  fake.pause = 2;
  const scripts: string[] = [];
  let leased = false;
  fake.psql = (input) => {
    scripts.push(input);
    if (input.includes(`'operation', 'probe'`))
      return { code: 0, stdout: leased ? recorded.probeLeased : recorded.probe };
    if (input.includes(`'operation', 'lease'`)) {
      leased = true;
      return { code: 0, stdout: recorded.lease };
    }
    return { code: 0, stdout: recorded.reap };
  };
  const a = adapter(fake);
  const [first, second] = await Promise.all([lease(a), lease(a)]);
  assert.equal(first.outcome, 'leased');
  assert.deepEqual(second, { outcome: 'refused', reason: 'conflict' });
  assert.deepEqual(kinds(scripts), ['probe', 'lease', 'probe']);
  // A release queued behind a lease of the holder runs after it.
  const queued = new FakeDocker();
  const order: string[] = [];
  queued.psql = (input) => {
    const kind = /'operation', '([a-z]+)'/u.exec(input)![1]!;
    order.push(kind);
    if (kind === 'probe') return { code: 0, stdout: recorded.probe };
    if (kind === 'lease') return { code: 0, stdout: recorded.lease };
    return { code: 0, stdout: recorded.release };
  };
  const b = adapter(queued);
  await Promise.all([lease(b), b.release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32))]);
  assert.deepEqual(order, ['probe', 'lease', 'release']);
});

// A row's own text never decides: the inspection of each listed id does.
test('claim 8: absence is proven by inspecting every container the name filter listed', async () => {
  const other = 'fedcba9876543210'.repeat(4);
  const third = '0011223344556677'.repeat(4);
  const rows = (...ids: string[]) =>
    ids
      .map((id) =>
        recorded.list
          .replace(containerId, id)
          .replace('"Names":"toy-postgres"', '"Names":"toy-x/y/z"'),
      )
      .join('');
  const ends = (a: ResourceAdapter) => [
    () => a.reap(resource, holder('a'), null),
    () => a.release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32)),
  ];
  const ours = new FakeDocker();
  ours.listed = rows(other, containerId);
  assert.equal((await lease(adapter(ours))).outcome, 'leased');
  assert.equal(ours.created, 0);
  // Only other containers inspected: absence, so an end is ended and a lease creates.
  for (const index of [0, 1]) {
    const fake = new FakeDocker();
    fake.listed = rows(other, third);
    assert.deepEqual(await ends(adapter(fake))[index]!(), { outcome: 'ended' });
    assert.equal(fake.calls.filter((call) => call.args[1] === 'inspect').length, 2);
  }
  // Two listed containers that both inspect to the configured name, a candidate that cannot be
  // inspected or read, a repeated or malformed id, or too many candidates: never absence.
  const twice = new FakeDocker();
  twice.listed = rows(other, containerId);
  twice.inspectById.set(
    other,
    inspectWith((v) => (v.Id = other)),
  );
  const unreadable = new FakeDocker();
  unreadable.listed = rows(other, containerId);
  unreadable.inspectById.set(other, '{"Id":\n');
  const repeated = new FakeDocker();
  repeated.listed = rows(other, other);
  const malformed = new FakeDocker();
  malformed.listed = '{"ID":"toy","Names":"toy-postgres"}\n';
  const many = new FakeDocker();
  many.listed = rows(
    ...Array.from({ length: 33 }, (_, n) => n.toString(16).padStart(2, '0').repeat(32)),
  );
  for (const fake of [twice, unreadable, repeated, malformed, many]) {
    const settled = new FakeDocker();
    Object.assign(settled, { listed: fake.listed, inspectById: fake.inspectById });
    assert.deepEqual(await ends(adapter(fake))[0]!(), {
      outcome: 'unconfirmed',
      reason: 'end_unconfirmed',
    });
    assert.deepEqual(await lease(adapter(settled)), { outcome: 'refused', reason: 'tool_failed' });
    assert.equal(settled.created, 0);
  }
});

test('ends are ended only when the counts prove nothing of the holder remains', async () => {
  const name = 'temrax_l_' + 'a'.repeat(32);
  const ends = (a: ResourceAdapter) => [
    () => a.release(resource, holder('a'), name),
    () => a.cancel(resource, holder('a')),
    () => a.reap(resource, holder('a'), null),
    () => a.reap(resource, holder('a'), name),
  ];
  // One answer per operation: `cancel` counts build databases and sessions, `release` and `reap`
  // also the role; `counts` gives the numbers (or other token texts) in that order.
  const shaped = (operation: string, counts: readonly string[], format = 'temrax-postgres-1') => {
    const keys =
      operation === 'cancel' ? ['databases', 'sessions'] : ['databases', 'roles', 'sessions'];
    const members = keys.map((key, index) => `"${key}" : ${counts[index] ?? counts.at(-1)}`);
    return `{"format" : "${format}", "operation" : "${operation}", ${members.join(', ')}}\n`;
  };
  const cases: [(operation: string) => Answer, string][] = [
    [(op) => ({ code: 0, stdout: shaped(op, ['0']) }), 'ended'],
    [(op) => ({ code: 0, stdout: shaped(op, ['1', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['0', '2', '2']) }), 'unconfirmed'],
    // A role left (release, reap) or a session left (cancel).
    [(op) => ({ code: 0, stdout: shaped(op, ['0', '1', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['-1', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['-1e-400', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['-0', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['0.0', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['0e0', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['"0"', '0']) }), 'unconfirmed'],
    [(op) => ({ code: 0, stdout: shaped(op, ['1, "databases" : 0', '0']) }), 'unconfirmed'],
    [
      (op) => ({ code: 0, stdout: shaped(op === 'cancel' ? 'release' : 'cancel', ['0']) }),
      'unconfirmed',
    ],
    [(op) => ({ code: 0, stdout: shaped(op, ['0'], 'temrax-postgres-0') }), 'unconfirmed'],
    [() => ({ code: 3, stdout: '' }), 'unconfirmed'],
    [() => ({ code: 0, throws: true }), 'unconfirmed'],
    [() => ({ code: 0, confirmedEnd: false, stdout: '{}' }), 'unconfirmed'],
    [(op) => ({ code: 0, confirmedEnd: false, stdout: shaped(op, ['0']) }), 'unconfirmed'],
    [() => ({ code: null, started: false }), 'unconfirmed'],
  ];
  const operations = ['release', 'cancel', 'reap', 'reap'];
  for (const [answer, expected] of cases)
    for (const [index, operation] of operations.entries()) {
      const fake = new FakeDocker();
      fake.psql = () => answer(operation);
      const outcome = await ends(adapter(fake))[index]!();
      assert.equal(outcome.outcome, expected, operation + ' ' + JSON.stringify(answer(operation)));
      if (expected === 'unconfirmed')
        assert.deepEqual(outcome, { outcome: 'unconfirmed', reason: 'end_unconfirmed' });
    }
  // Lanes: release on the holder's lane, cancel and reap on lanes of their own.
  for (const [index, lane] of ['holder-', 'cancel-', 'reap-'].entries()) {
    const fake = new FakeDocker();
    fake.psql = () => ({ code: 0, stdout: shaped(operations[index]!, ['0']) });
    assert.deepEqual(await ends(adapter(fake))[index]!(), { outcome: 'ended' });
    assert.deepEqual([...new Set(fake.calls.map((call) => call.lane))], [lane + 'a'.repeat(32)]);
  }
});

test('ends without the container are ended; a foreign container refuses; a wrong lease refuses', async () => {
  const absent = new FakeDocker();
  absent.listed = null;
  const a = adapter(absent);
  assert.deepEqual(await a.reap(resource, holder('a'), null), { outcome: 'ended' });
  assert.equal(absent.created, 0);
  const foreign = new FakeDocker();
  foreign.inspected = inspectWith((v) => (v.Config.Image = 'toy:1'));
  assert.deepEqual(
    await adapter(foreign).release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32)),
    {
      outcome: 'refused',
      reason: 'conflict',
    },
  );
  const none = new FakeDocker();
  const b = adapter(none);
  for (const wrong of ['temrax_l_' + 'b'.repeat(32), 'none', 'temrax_template_1'])
    assert.deepEqual(await b.release(resource, holder('a'), wrong), {
      outcome: 'refused',
      reason: 'conflict',
    });
  assert.deepEqual(await b.reap({ name: 'toy-none', provider: 'none' }, holder('a'), null), {
    outcome: 'refused',
    reason: 'invalid_settings',
  });
  assert.deepEqual(await b.release(resource, { acquisition: 'A'.repeat(32), entry: 'load' }, 'x'), {
    outcome: 'refused',
    reason: 'invalid_settings',
  });
  assert.equal(none.calls.length, 0);
});

test('status reports what is known and null for what is not', async () => {
  const cases: [(fake: FakeDocker) => void, object][] = [
    [
      () => {},
      { available: true, leases: ['temrax_l_' + '0123456789abcdef'.repeat(2)], reason: null },
    ],
    [
      (f) => (f.psql = () => ({ code: 0, stdout: recorded.statusEmpty })),
      { available: true, leases: [], reason: null },
    ],
    [(f) => (f.listed = null), { available: false, leases: [], reason: 'unavailable' }],
    [
      (f) => (f.inspected = inspectWith((v) => (v.Config.Image = 'toy:1'))),
      { available: false, leases: null, reason: 'conflict' },
    ],
    [
      (f) => (f.inspected = inspectWith((v) => (v.State.Status = 'exited'))),
      { available: false, leases: null, reason: 'unavailable' },
    ],
    [(f) => (f.ready = [{ code: 2 }]), { available: false, leases: null, reason: 'unavailable' }],
    [(f) => (f.version = { code: 1 }), { available: null, leases: null, reason: 'unavailable' }],
    [
      (f) => (f.version = { code: 0, stdout: 'toy\n' }),
      { available: null, leases: null, reason: 'tool_failed' },
    ],
    [
      (f) =>
        (f.psql = () => ({ code: 0, stdout: recorded.status.replace('temrax_l_', 'temrax_x_') })),
      { available: null, leases: null, reason: 'tool_failed' },
    ],
    [
      (f) => (f.psql = () => ({ code: 0, throws: true })),
      { available: null, leases: null, reason: 'tool_failed' },
    ],
  ];
  for (const [change, expected] of cases) {
    const fake = new FakeDocker();
    change(fake);
    assert.deepEqual(await adapter(fake).status(resource), expected, String(change));
    assert.equal(fake.created + fake.started, 0);
    assert.ok(fake.calls.every((call) => call.lane === 'status'));
  }
  assert.deepEqual(await adapter(new FakeDocker()).status({ name: 'toy-none', provider: 'none' }), {
    available: null,
    leases: null,
    reason: 'invalid_settings',
  });
});

test('deadline and cancellation: refused before any call, or from the execution', async () => {
  const fake = new FakeDocker();
  const a = adapter(fake);
  assert.deepEqual(await a.lease({ resource, holder: holder('a'), deadline: Date.now() - 1 }), {
    outcome: 'refused',
    reason: 'deadline_passed',
  });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(
    await a.lease({ resource, holder: holder('a'), deadline: later(), signal: aborted.signal }),
    { outcome: 'refused', reason: 'cancelled' },
  );
  assert.deepEqual(
    await a.lease({
      resource: { name: 'toy-none', provider: 'none' },
      holder: holder('a'),
      deadline: later(),
    }),
    {
      outcome: 'refused',
      reason: 'invalid_settings',
    },
  );
  assert.equal(fake.calls.length, 0);
  for (const [answer, reason] of [
    [{ code: null, started: false, expired: true }, 'deadline_passed'],
    [{ code: null, started: false, aborted: true }, 'cancelled'],
    [{ code: 0, throws: true }, 'tool_failed'],
  ] as const) {
    const late = new FakeDocker();
    late.version = answer;
    assert.deepEqual(await lease(adapter(late)), { outcome: 'refused', reason });
  }
  // A container that never becomes ready refuses at the deadline.
  let now = 0;
  const slow = new FakeDocker();
  slow.ready = Array.from({ length: 100 }, () => ({ code: 1 }));
  const clocked = adapter(slow, () => (now += 10));
  assert.deepEqual(await clocked.lease({ resource, holder: holder('a'), deadline: 200 }), {
    outcome: 'refused',
    reason: 'deadline_passed',
  });
  assert.ok(!slow.calls.some((call) => call.args.includes('psql')));
});

test('two holders lease in parallel; each lane runs one call at a time', async () => {
  const fake = new FakeDocker();
  fake.pause = 2;
  const a = adapter(fake);
  const outcomes: LeaseOutcome[] = await Promise.all([
    lease(a, 'a'),
    lease(a, 'b'),
    a.status(resource) as Promise<never>,
  ]);
  assert.equal(outcomes[0]!.outcome, 'leased');
  assert.equal(outcomes[1]!.outcome, 'leased');
  assert.notEqual(
    (outcomes[0] as { lease: string }).lease,
    (outcomes[1] as { lease: string }).lease,
  );
  for (const [lane, most] of fake.most) assert.equal(most, 1, lane);
  assert.deepEqual([...fake.most.keys()].sort(), [
    'holder-' + 'a'.repeat(32),
    'holder-' + 'b'.repeat(32),
    'status',
  ]);
  onlyAllowed(fake, ['a', 'b']);
  // Calls of two operations on one lane never overlap.
  const shared = new FakeDocker();
  shared.pause = 2;
  const b = adapter(shared);
  await Promise.all([b.status(resource), b.status(resource), b.status(resource)]);
  await Promise.all([
    lease(b, 'c'),
    b.release(resource, holder('c'), 'temrax_l_' + 'c'.repeat(32)),
  ]);
  assert.deepEqual([...shared.most.values()], [1, 1]);
});

test('passwords: the superuser password never leaves the container, the lease password only to its holder', async () => {
  const fake = new FakeDocker();
  const a = adapter(fake);
  const leased = await lease(a);
  assert.equal(leased.outcome, 'leased');
  const secret = leased.outcome === 'leased' ? leased.environment.PGPASSWORD! : '';
  const answers = [
    await a.status(resource),
    await a.release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32)),
    await a.cancel(resource, holder('a')),
    await a.reap(resource, holder('a'), null),
  ];
  for (const answer of [...answers, leased]) assert.ok(!JSON.stringify(answer).includes(password));
  for (const answer of answers) assert.ok(!JSON.stringify(answer).includes(secret));
  for (const call of fake.calls)
    for (const value of [password, secret]) {
      assert.ok(!call.args.join(' ').includes(value));
      assert.ok(!call.input.includes(value));
      assert.ok(!Object.values(call.env).includes(value));
    }
  // A second lease of another holder gets another password.
  const other = await lease(a, 'b');
  assert.equal(other.outcome, 'leased');
  assert.notEqual(other.outcome === 'leased' ? other.environment.PGPASSWORD : secret, secret);
});

test('scripts name only what derives from the acquisition and read one recorded answer', () => {
  const acquisition = 'c'.repeat(32);
  const verifier = scramVerifier('toy-password', Buffer.alloc(16, 7));
  const names = (script: string) =>
    [
      ...new Set([...script.matchAll(/temrax_[a-z]+_[0-9a-f1]+/gu)].map((match) => match[0])),
    ].sort();
  assert.deepEqual(names(leaseScript(acquisition, 1000, verifier)), [
    'temrax_b_' + acquisition,
    'temrax_l_' + acquisition,
    'temrax_r_' + acquisition,
    'temrax_template_1',
  ]);
  assert.deepEqual(names(probeScript(acquisition, 1000)), [
    'temrax_b_' + acquisition,
    'temrax_l_' + acquisition,
    'temrax_r_' + acquisition,
  ]);
  const cancel = endScript('cancel', acquisition, 1000);
  assert.ok(cancel.includes('ALTER DATABASE temrax_b_' + acquisition + ' WITH IS_TEMPLATE false;'));
  assert.ok(cancel.includes('DROP DATABASE IF EXISTS temrax_b_' + acquisition));
  assert.ok(!cancel.includes('DROP DATABASE IF EXISTS temrax_l_'));
  assert.ok(!cancel.includes('DROP ROLE'));
  assert.ok(!cancel.includes('NOLOGIN'));
  for (const operation of ['release', 'reap'] as const) {
    const script = endScript(operation, acquisition, 1000);
    assert.ok(script.includes('DROP DATABASE IF EXISTS temrax_l_' + acquisition));
    assert.ok(script.includes('DROP ROLE IF EXISTS temrax_r_' + acquisition));
    assert.ok(script.includes(`usename = 'temrax_r_${acquisition}'`));
    // The role logs in no more before its sessions end; every dropped database is unmarked first.
    assert.ok(
      script.indexOf(`ALTER ROLE temrax_r_${acquisition} NOLOGIN;`) <
        script.indexOf('pg_terminate_backend'),
    );
    for (const kind of ['b', 'l'])
      assert.ok(
        script.indexOf(`ALTER DATABASE temrax_${kind}_${acquisition} WITH IS_TEMPLATE false;`) <
          script.indexOf(`DROP DATABASE IF EXISTS temrax_${kind}_${acquisition}`) &&
          script.includes(`ALTER DATABASE temrax_${kind}_${acquisition} WITH IS_TEMPLATE false;`),
      );
    // The template mark of a build database is cleared before it is dropped.
    assert.ok(
      script.indexOf('IS_TEMPLATE false') < script.indexOf('DROP DATABASE IF EXISTS temrax_b_'),
    );
  }
  assert.ok(statusScript(1000).startsWith('SET statement_timeout = 1000;'));
  assert.ok(leaseScript(acquisition, 0, verifier).startsWith('SET statement_timeout = 1;'));
  assert.ok(
    leaseScript(acquisition, 9e15, verifier).startsWith('SET statement_timeout = 2147483647;'),
  );
  for (const bad of ['C'.repeat(32), 'c'.repeat(31), "c'; DROP"])
    assert.throws(() => leaseScript(bad, 1, verifier));
  for (const bad of ['toy-password', verifier + "'", verifier.replace('4096', '1')])
    assert.throws(() => leaseScript(acquisition, 1, bad), /invalid-verifier/u);
  // The verifier: SCRAM-SHA-256 with 4096 iterations, the salt given, never the password itself.
  assert.match(verifier, /^SCRAM-SHA-256\$4096:BwcHBwcHBwcHBwcHBwcHBw==\$/u);
  assert.equal(scramVerifier('toy-password', Buffer.alloc(16, 7)), verifier);
  assert.notEqual(scramVerifier('toy-password'), scramVerifier('toy-password'));
  assert.ok(!verifier.includes('toy-password'));
  // The recorded samples decode; the readers of API 1.44 are the only ones registered.
  const version = readVersion(recorded.version);
  assert.deepEqual(version, { clientApi: '1.44', serverOs: 'linux' });
  const readers = containerAnswers(version);
  assert.deepEqual(readers.listed(recorded.list), [containerId]);
  assert.deepEqual(readers.listed(''), []);
  const fit = fitOf(readers.inspected(recorded.inspect, containerId), resource);
  assert.deepEqual(fit, { fit: 'own', running: true, state: 'running' });
  assert.throws(() => containerAnswers({ clientApi: '1.43', serverOs: 'linux' }));
  assert.throws(() =>
    readers.inspected(
      recorded.inspect.replace('"Name":', '"Name":"/toy-other","Name":'),
      containerId,
    ),
  );
  assert.deepEqual(readAnswer(recorded.probe), {
    operation: 'probe',
    leased: false,
    leftover: false,
  });
  assert.deepEqual(readAnswer(recorded.lease), { operation: 'lease', built: true, same: true });
  assert.deepEqual(readAnswer(recorded.cancel), { operation: 'cancel', databases: 0, sessions: 0 });
  assert.deepEqual(readAnswer(recorded.reap), {
    operation: 'reap',
    databases: 0,
    roles: 0,
    sessions: 0,
  });
  assert.deepEqual(readAnswer(recorded.statusEmpty), { operation: 'status', leases: [] });
  for (const bad of [
    recorded.cancel.replace('"databases" : 0', '"databases" : -1'),
    recorded.cancel.replace('"sessions" : 0', '"sessions" : 0.5'),
    recorded.cancel.replace('"sessions" : 0', '"sessions" : -1e-400'),
    recorded.cancel.replace('"sessions" : 0', '"sessions" : 0, "sessions" : 0'),
    recorded.cancel + '\n',
  ])
    assert.throws(() => readAnswer(bad), JSON.stringify(bad));
});

test('parallel holders: every lease change to a row other holders share runs under the builder lock', () => {
  // PostgreSQL refuses an update of a catalog row another session changed after this one read it
  // (`tuple concurrently updated`), so a statement that changes a row every holder writes must
  // hold the builder lock. A holder's own role and lease database are its alone.
  const acquisition = 'd'.repeat(32);
  const script = leaseScript(acquisition, 1000, scramVerifier('toy-password', Buffer.alloc(16, 3)));
  const lines = script.split('\n');
  const locks = lines.flatMap((line, index) =>
    line.includes(`pg_advisory_lock(${builderLock})`) ? [index] : [],
  );
  const unlocks = lines.flatMap((line, index) =>
    line.includes(`pg_advisory_unlock(${builderLock})`) ? [index] : [],
  );
  assert.equal(locks.length, 1, script);
  assert.equal(unlocks.length, 1, script);
  const [lock, unlock] = [locks[0]!, unlocks[0]!];
  const own = new RegExp(String.raw`\btemrax_[lr]_${acquisition}\b`, 'u');
  const changes = /^(?:REVOKE|GRANT|ALTER|CREATE|DROP|COMMENT|SECURITY|REASSIGN)\b/u;
  const shared = lines.flatMap((line, index) =>
    changes.test(line) && !own.test(line) ? [index] : [],
  );
  assert.ok(
    shared.some((index) =>
      lines[index]!.startsWith('REVOKE CONNECT, TEMPORARY ON DATABASE postgres'),
    ),
    script,
  );
  for (const index of shared)
    assert.ok(lock < index && index < unlock, `outside the builder lock: ${lines[index]}`);
});
