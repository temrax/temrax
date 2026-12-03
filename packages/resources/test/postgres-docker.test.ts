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
import { endScript, leaseScript, readAnswer, statusScript } from '../src/postgres.ts';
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
  assert.deepEqual(outcome, {
    outcome: 'leased',
    lease: name,
    environment: {
      PGHOST: '127.0.0.1',
      PGPORT: '25432',
      PGDATABASE: name,
      PGUSER: 'postgres',
      PGPASSWORD: password,
      DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:25432/${name}`,
    },
  });
  assert.equal(fake.created, 1);
  assert.equal(fake.started, 0);
  onlyAllowed(fake);
  const create = fake.calls.find((call) => call.args[1] === 'run')!;
  const generated = create.env.POSTGRES_PASSWORD!;
  assert.match(generated, /^[0-9a-f]{64}$/);
  assert.deepEqual(create.sensitiveValues, [generated]);
  for (const call of fake.calls) {
    assert.equal(call.lane, 'holder-' + 'a'.repeat(32));
    assert.equal(call.env.DOCKER_API_VERSION, '1.44');
    assert.equal(Object.hasOwn(call.env, 'TOY_TOKEN'), false);
    assert.ok(!call.args.some((arg) => arg.includes(generated) || arg.includes(password)));
    assert.ok(!call.input.includes(password));
  }
  const script = fake.calls.find((call) => call.args.includes('psql'))!.input;
  assert.ok(script.includes(`CREATE DATABASE ${name} TEMPLATE temrax_template_1;`));
  assert.ok(script.includes('pg_advisory_lock('));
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
    (v: any) => (v.Name = '/toy-postgres-2'),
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
    [{ psqlAnswer: { code: 3, stdout: '' } }, 'tool_failed'],
    [
      {
        psqlAnswer: {
          code: 0,
          stdout: recorded.lease.replace('temrax-postgres-1', 'temrax-postgres-2'),
        },
      },
      'tool_failed',
    ],
    [
      { psqlAnswer: { code: 0, stdout: recorded.lease.replace('}', ', "extra" : 1}') } },
      'tool_failed',
    ],
    [
      { psqlAnswer: { code: 0, stdout: recorded.lease.replace('"created"', '"made"') } },
      'tool_failed',
    ],
    [{ psqlAnswer: { code: 0, stdout: recorded.lease.replace('true', '"true"') } }, 'tool_failed'],
    [{ psqlAnswer: { code: 0, stdout: recorded.lease + recorded.lease } }, 'tool_failed'],
    [{ psqlAnswer: { code: 0, stdout: recorded.release } }, 'tool_failed'],
    [{ psqlAnswer: { code: 0, stdout: recorded.leaseExists } }, 'conflict'],
    [{ ready: [{ code: 3 }] }, 'tool_failed'],
    [{ ready: [{ code: 127 }] }, 'tool_failed'],
  ];
  for (const [change, reason] of cases) {
    const fake = new FakeDocker();
    const { psqlAnswer, ...rest } = change;
    Object.assign(fake, rest);
    if (psqlAnswer) fake.psql = () => psqlAnswer;
    assert.deepEqual(
      await lease(adapter(fake)),
      { outcome: 'refused', reason },
      JSON.stringify(change).slice(0, 160),
    );
  }
  // A container whose name only contains the configured one is not it: creation follows.
  const fake = new FakeDocker();
  fake.listed = recorded.list.replace('"Names":"toy-postgres"', '"Names":"toy-postgres-2"');
  assert.equal((await lease(adapter(fake))).outcome, 'leased');
  assert.equal(fake.created, 1);
});

test('a clone that differs from its template is removed and refused', async () => {
  const fake = new FakeDocker();
  const scripts: string[] = [];
  fake.psql = (input) => {
    scripts.push(input);
    return scripts.length === 1
      ? { code: 0, stdout: recorded.lease.replace('"same" : true', '"same" : false') }
      : { code: 0, stdout: recorded.release.replace('"release"', '"reap"') };
  };
  assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason: 'conflict' });
  assert.equal(scripts.length, 2);
  assert.ok(scripts[1]!.includes('DROP DATABASE IF EXISTS temrax_l_' + 'a'.repeat(32)));
});

test('a lease that fails once its script ran reaps the holder; an earlier lease is kept', async () => {
  for (const [first, reason, reaped] of [
    [{ code: 3, stdout: '' }, 'tool_failed', true],
    [{ code: null, started: false, expired: true }, 'deadline_passed', true],
    [{ code: 0, stdout: 'toy\n' }, 'tool_failed', true],
    [{ code: 0, stdout: recorded.leaseExists }, 'conflict', false],
  ] as const) {
    const fake = new FakeDocker();
    const scripts: string[] = [];
    fake.psql = (input) => {
      scripts.push(input);
      return scripts.length === 1
        ? first
        : { code: 0, stdout: recorded.release.replace('"release"', '"reap"') };
    };
    assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason });
    assert.equal(scripts.length, reaped ? 2 : 1, JSON.stringify(first));
    if (reaped) assert.ok(scripts[1]!.includes(`'operation', 'reap'`));
  }
  // Before the script ran nothing was created, so nothing is reaped.
  const fake = new FakeDocker();
  fake.ready = [{ code: 3 }];
  assert.deepEqual(await lease(adapter(fake)), { outcome: 'refused', reason: 'tool_failed' });
  assert.ok(!fake.calls.some((call) => call.args.includes('psql')));
});

test('ends are ended only when the counts prove nothing of the holder remains', async () => {
  const name = 'temrax_l_' + 'a'.repeat(32);
  const ends = (a: ResourceAdapter) => [
    () => a.release(resource, holder('a'), name),
    () => a.cancel(resource, holder('a')),
    () => a.reap(resource, holder('a'), null),
    () => a.reap(resource, holder('a'), name),
  ];
  const answers: [Answer, string][] = [
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : 0, "sessions" : 0}\n',
      },
      'ended',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : 1, "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : 0, "sessions" : 2}\n',
      },
      'unconfirmed',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : -1, "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : "0", "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "lease", "databases" : 0, "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [
      {
        code: 0,
        stdout:
          '{"format" : "temrax-postgres-0", "operation" : "OP", "databases" : 0, "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [{ code: 3, stdout: '' }, 'unconfirmed'],
    [{ code: 0, throws: true }, 'unconfirmed'],
    [{ code: 0, confirmedEnd: false, stdout: '{}' }, 'unconfirmed'],
    [
      {
        code: 0,
        confirmedEnd: false,
        stdout:
          '{"format" : "temrax-postgres-1", "operation" : "OP", "databases" : 0, "sessions" : 0}\n',
      },
      'unconfirmed',
    ],
    [{ code: null, started: false }, 'unconfirmed'],
  ];
  const operations = ['release', 'cancel', 'reap', 'reap'];
  for (const [answer, expected] of answers)
    for (const [index, operation] of operations.entries()) {
      const fake = new FakeDocker();
      fake.psql = () => ({ ...answer, stdout: answer.stdout?.replace('OP', operation) });
      const outcome = await ends(adapter(fake))[index]!();
      assert.equal(outcome.outcome, expected, operation + ' ' + JSON.stringify(answer));
      if (expected === 'unconfirmed')
        assert.deepEqual(outcome, { outcome: 'unconfirmed', reason: 'end_unconfirmed' });
    }
  // Lanes: release on the holder's lane, cancel and reap on lanes of their own.
  for (const [index, lane] of ['holder-', 'cancel-', 'reap-'].entries()) {
    const fake = new FakeDocker();
    fake.psql = () => ({
      code: 0,
      stdout: answers[0]![0].stdout!.replace('OP', operations[index]!),
    });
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

test('the password reaches only the run environment: never an argument, script, answer or error', async () => {
  const fake = new FakeDocker();
  const a = adapter(fake);
  const answers = [
    await a.status(resource),
    await a.release(resource, holder('a'), 'temrax_l_' + 'a'.repeat(32)),
    await a.cancel(resource, holder('a')),
    await a.reap(resource, holder('a'), null),
  ];
  for (const answer of answers) assert.ok(!JSON.stringify(answer).includes(password));
  for (const call of fake.calls) {
    assert.ok(!call.args.join(' ').includes(password));
    assert.ok(!call.input.includes(password));
    assert.equal(Object.hasOwn(call.env, 'POSTGRES_PASSWORD'), false);
  }
  const leased = await lease(adapter(new FakeDocker()));
  assert.equal(leased.outcome, 'leased');
});

test('scripts name only databases derived from the acquisition and read one recorded answer', () => {
  const acquisition = 'c'.repeat(32);
  const names = (script: string) =>
    [...script.matchAll(/temrax_[a-z]+_[0-9a-f1]+/gu)].map((match) => match[0]).sort();
  assert.deepEqual(
    [...new Set(names(leaseScript(acquisition, 1000)))],
    ['temrax_b_' + acquisition, 'temrax_l_' + acquisition, 'temrax_template_1'],
  );
  const cancel = endScript('cancel', acquisition, 1000);
  assert.ok(cancel.includes('DROP DATABASE IF EXISTS temrax_b_' + acquisition));
  assert.ok(!cancel.includes('DROP DATABASE IF EXISTS temrax_l_'));
  for (const operation of ['release', 'reap'] as const)
    assert.ok(
      endScript(operation, acquisition, 1000).includes(
        'DROP DATABASE IF EXISTS temrax_l_' + acquisition,
      ),
    );
  assert.ok(statusScript(1000).startsWith('SET statement_timeout = 1000;'));
  assert.ok(leaseScript(acquisition, 0).startsWith('SET statement_timeout = 1;'));
  assert.ok(leaseScript(acquisition, 9e15).startsWith('SET statement_timeout = 2147483647;'));
  for (const bad of ['C'.repeat(32), 'c'.repeat(31), "c'; DROP"])
    assert.throws(() => leaseScript(bad, 1));
  // The recorded samples decode; the readers of API 1.44 are the only ones registered.
  const version = readVersion(recorded.version);
  assert.deepEqual(version, { clientApi: '1.44', serverOs: 'linux' });
  const readers = containerAnswers(version);
  assert.equal(readers.listed(recorded.list, 'toy-postgres'), containerId);
  assert.equal(readers.listed(recorded.list, 'toy'), null);
  const fit = fitOf(readers.inspected(recorded.inspect, containerId), resource);
  assert.deepEqual(fit, { fit: 'own', password, running: true, state: 'running' });
  assert.throws(() => containerAnswers({ clientApi: '1.43', serverOs: 'linux' }));
  assert.deepEqual(readAnswer(recorded.lease), {
    operation: 'lease',
    state: 'created',
    built: true,
    same: true,
  });
  assert.deepEqual(readAnswer(recorded.cancel), { operation: 'cancel', databases: 0, sessions: 0 });
  assert.deepEqual(readAnswer(recorded.statusEmpty), { operation: 'status', leases: [] });
  for (const bad of [
    recorded.cancel.replace('"databases" : 0', '"databases" : -1'),
    recorded.cancel.replace('"sessions" : 0', '"sessions" : 0.5'),
    recorded.cancel + '\n',
  ])
    assert.throws(() => readAnswer(bad), JSON.stringify(bad));
});
