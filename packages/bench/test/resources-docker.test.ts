// Evidence for `postgres-docker` against a real Docker with a Linux daemon, every adapter call
// through the supervisor's streaming execution, as the entry layer will wire it. It runs only with
// TEMRAX_DOCKER_EVIDENCE=1 (the CI job `resources-docker` on ubuntu-latest, or a host with a Linux
// container runtime): it pulls an image and publishes one loopback port, so the default suite
// skips it and names the gap. With the variable set, a missing Docker fails the run.
// TEMRAX_EVIDENCE_ROOT names the folder for the supervisor's job directories when the temporary
// folder does not pass the supervisor's storage check (on Windows: owner and write access).
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import type { LeaseHolder, LeaseOutcome } from '@temrax/core/execution';
import {
  builderLock,
  postgresDockerAdapter,
  type ToolExecution,
} from '@temrax/resources/postgres-docker';
import { nativeExecution } from '@temrax/supervisor/execution';

const wanted = process.env.TEMRAX_DOCKER_EVIDENCE === '1';
const gap =
  'gap: postgres-docker against a real Docker is not shown in this run ' +
  '(set TEMRAX_DOCKER_EVIDENCE=1 where a Docker with a Linux daemon runs)';
// PostgreSQL 18.4, pinned by digest (PostgreSQL licence); a run may name another image.
const image =
  process.env.TEMRAX_EVIDENCE_IMAGE ??
  'postgres:18.4@sha256:3a82e1f56c8f0f5616a11103ac3d47e632c3938698946a7ad26da0df1334744a';

function dockerPath(): string | null {
  const names = process.platform === 'win32' ? ['docker.exe'] : ['docker'];
  for (const folder of (process.env.PATH ?? '').split(delimiter))
    for (const name of names)
      if (folder && existsSync(join(folder, name))) return join(folder, name);
  return null;
}
// The Docker client's own environment for the test's direct calls (never the test runner's).
const clientNames =
  /^(?:PATH|HOME|USERPROFILE|PROGRAMDATA|PROGRAMFILES|SYSTEMROOT|WINDIR|TEMP|TMP|XDG_RUNTIME_DIR|DOCKER_[A-Z_]+)$/iu;
const clientEnv: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && clientNames.test(entry[0]),
  ),
);
const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const holder = (): LeaseHolder => ({ acquisition: hex(16), entry: 'load' });
// Every supervised call: lane, the first three arguments, exit code, duration and the start of its
// standard error, shown only when a lease fails.
const trace: string[] = [];
const leased = (outcome: LeaseOutcome) => {
  assert.equal(outcome.outcome, 'leased', [JSON.stringify(outcome), ...trace].join('\n'));
  return outcome as Extract<LeaseOutcome, { outcome: 'leased' }>;
};
function filesBelow(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

test(
  'postgres-docker against a real Docker: lease, use, status, cancel, release and reap',
  {
    skip: wanted ? false : gap,
    timeout: 600_000,
  },
  async (t) => {
    const docker = dockerPath();
    assert.ok(docker, 'TEMRAX_DOCKER_EVIDENCE=1 but no Docker client on the PATH');
    const root = realpathSync.native(
      mkdtempSync(join(process.env.TEMRAX_EVIDENCE_ROOT ?? tmpdir(), 'temrax-docker-evidence-')),
    );
    const container = 'temrax-evidence-' + hex(3);
    const foreign = 'temrax-foreign-' + hex(3);
    const port = 20000 + Math.floor(Math.random() * 9000);
    const plain = (args: string[], input?: string) =>
      execFileSync(docker, args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'] });
    const sql = (statement: string) =>
      plain([
        'container',
        'exec',
        container,
        'psql',
        '--no-psqlrc',
        '--quiet',
        '--no-align',
        '--tuples-only',
        '--username',
        'postgres',
        '--dbname',
        'postgres',
        '--command',
        statement,
      ]).trim();
    t.after(() => {
      for (const name of [container, foreign])
        try {
          plain(['container', 'rm', '--force', '--volumes', name]);
        } catch {
          // absent
        }
      rmSync(root, { recursive: true, force: true });
    });
    const executions = new Map<string, ToolExecution>();
    const execution = (lane: string): ToolExecution => {
      let found = executions.get(lane);
      if (!found) {
        const inner = nativeExecution(join(root, 'jobs', lane));
        found = async (command) => {
          const start = Date.now();
          const head = lane + ' ' + command.args.slice(0, 3).join(' ');
          try {
            const result = await inner(command);
            const error = result.stderr.trim().replace(/\s+/gu, ' ').slice(-240);
            trace.push(`${head} -> ${result.code} ${Date.now() - start} ms ${error}`);
            return result;
          } catch (error) {
            trace.push(`${head} -> threw ${String(error)}`);
            throw error;
          }
        };
        executions.set(lane, found);
      }
      return found;
    };
    const adapter = postgresDockerAdapter({
      docker,
      cwd: root,
      environment: process.env,
      execution,
    });
    const resource = {
      name: 'toy-db',
      provider: 'postgres-docker',
      container,
      port,
      image,
    } as const;
    const timed = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
      const start = Date.now();
      const result = await work();
      t.diagnostic(`${label}: ${Date.now() - start} ms`);
      return result;
    };
    const deadline = () => Date.now() + 240_000;

    assert.deepEqual(await adapter.status(resource), {
      available: false,
      leases: [],
      reason: 'unavailable',
    });

    // Two holders in parallel: one shared container, one template, two cloned databases.
    const [a, b] = [holder(), holder()];
    const [leaseA, leaseB] = (
      await timed('two parallel leases (container, template, clones)', () =>
        Promise.all([
          adapter.lease({ resource, holder: a, deadline: deadline() }),
          adapter.lease({ resource, holder: b, deadline: deadline() }),
        ]),
      )
    ).map(leased) as [ReturnType<typeof leased>, ReturnType<typeof leased>];
    assert.notEqual(leaseA.lease, leaseB.lease);
    const containerId = plain(['container', 'inspect', '--format', '{{.Id}}', container]).trim();
    assert.equal(
      sql(
        "SELECT count(*) FROM pg_database WHERE datname = 'temrax_template_1' AND datistemplate AND NOT datallowconn",
      ),
      '1',
    );
    assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname LIKE 'temrax_b_%'"), '0');
    assert.equal(
      plain(['container', 'ls', '--all', '--quiet', '--filter', 'name=' + container])
        .trim()
        .split('\n').length,
      1,
    );

    // Use: each holder writes into its own database with the environment it was given.
    const use = (
      lease: ReturnType<typeof leased>,
      lane: string,
      statement: string,
      database = lease.environment.PGDATABASE!,
    ) =>
      execution(lane)({
        executable: docker,
        cwd: root,
        args: [
          'container',
          'exec',
          '--env',
          'PGPASSWORD',
          container,
          'psql',
          '--no-psqlrc',
          '--quiet',
          '--tuples-only',
          '--no-align',
          '--host',
          '127.0.0.1',
          '--username',
          lease.environment.PGUSER!,
          '--dbname',
          database,
          '--command',
          statement,
        ],
        env: { ...clientEnv, PGPASSWORD: lease.environment.PGPASSWORD! },
        input: '',
        sensitiveValues: [lease.environment.PGPASSWORD!],
        deadline: Date.now() + 120_000,
      });
    const write =
      'CREATE TABLE toy_item (id integer); INSERT INTO toy_item VALUES (1); SELECT count(*) FROM toy_item';
    const used = await timed('use in both databases (parallel)', () =>
      Promise.all([use(leaseA, 'use-a', write), use(leaseB, 'use-b', write)]),
    );
    for (const result of used) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), '1');
    }
    // Isolation: a holder's role reaches neither another holder's database, nor the maintenance
    // database, nor the template, and cannot change the template.
    for (const target of [leaseB.lease, 'postgres', 'template1', 'temrax_template_1']) {
      const denied = await use(leaseA, 'use-a', 'SELECT 1', target);
      assert.notEqual(denied.code, 0, target);
    }
    const altered = await use(
      leaseA,
      'use-a',
      'ALTER DATABASE temrax_template_1 WITH ALLOW_CONNECTIONS true',
    );
    assert.notEqual(altered.code, 0);
    assert.equal(
      sql(`SELECT datallowconn FROM pg_database WHERE datname = 'temrax_template_1'`),
      'f',
    );
    assert.equal(
      sql(
        `SELECT rolsuper OR rolcreatedb OR rolcreaterole FROM pg_roles WHERE rolname = '${leaseA.environment.PGUSER}'`,
      ),
      'f',
    );
    const hostPsql =
      process.platform === 'win32'
        ? null
        : (() => {
            for (const folder of (process.env.PATH ?? '').split(delimiter))
              if (folder && existsSync(join(folder, 'psql'))) return join(folder, 'psql');
            return null;
          })();
    if (hostPsql) {
      // From the host through the published port, with exactly the lease environment.
      const answer = execFileSync(
        hostPsql,
        ['--no-psqlrc', '--tuples-only', '--no-align', '--command', 'SELECT current_database()'],
        {
          encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '', ...leaseA.environment },
        },
      );
      assert.equal(answer.trim(), leaseA.lease);
      t.diagnostic('host psql reached the lease through the published port');
    } else t.diagnostic('no host psql: the port is shown by the container binding only');

    assert.deepEqual(await adapter.status(resource), {
      available: true,
      leases: [leaseA.lease, leaseB.lease].sort(),
      reason: null,
    });
    // A resource leased twice is refused and the first lease stays.
    assert.deepEqual(await adapter.lease({ resource, holder: a, deadline: deadline() }), {
      outcome: 'refused',
      reason: 'conflict',
    });
    assert.equal(sql(`SELECT count(*) FROM pg_database WHERE datname = '${leaseA.lease}'`), '1');

    // Cancel ends B's work in progress; its database stays until release or reap.
    const sleeping = use(leaseB, 'use-b', 'SELECT pg_sleep(60)');
    for (
      let i = 0;
      i < 100 &&
      sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${leaseB.lease}'`) === '0';
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(
      await timed('cancel with a running session', () => adapter.cancel(resource, b)),
      {
        outcome: 'ended',
      },
    );
    const stopped = await sleeping;
    assert.notEqual(stopped.code, 0);
    assert.equal(
      sql(`SELECT count(*) FROM pg_stat_activity WHERE datname = '${leaseB.lease}'`),
      '0',
    );
    assert.equal(sql(`SELECT count(*) FROM pg_database WHERE datname = '${leaseB.lease}'`), '1');

    assert.deepEqual(await timed('release', () => adapter.release(resource, a, leaseA.lease)), {
      outcome: 'ended',
    });
    assert.deepEqual((await adapter.status(resource)).leases, [leaseB.lease]);
    assert.deepEqual(
      await timed('reap without a recorded lease', () => adapter.reap(resource, b, null)),
      {
        outcome: 'ended',
      },
    );
    assert.deepEqual((await adapter.status(resource)).leases, []);

    // A holder that crashed between marking its build database as a template and publishing it:
    // reap clears the mark and removes it.
    const c = holder();
    sql(`CREATE DATABASE temrax_b_${c.acquisition}`);
    sql(`ALTER DATABASE temrax_b_${c.acquisition} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`);
    assert.deepEqual(await adapter.reap(resource, c, null), { outcome: 'ended' });
    assert.equal(
      sql(`SELECT count(*) FROM pg_database WHERE datname = 'temrax_b_${c.acquisition}'`),
      '0',
    );

    // Parallel holders on a running container. A holder whose setup meets another holder's change
    // to the shared maintenance database rows waits for it instead of failing with `tuple
    // concurrently updated`. The rival holder is a session that keeps its change uncommitted under
    // the builder lock until some session waits for one of its locks, and commits only then; it
    // fails if none waits within a minute. So the lease's own setup provably overlaps the open
    // change: without the builder lock around it, the lease waits for the rival's row and fails
    // when the rival commits; with it, the lease waits for the lock and succeeds.
    const rival = spawn(
      docker,
      [
        'container',
        'exec',
        '--interactive',
        '--env',
        'PGAPPNAME=temrax-rival',
        container,
        'psql',
        '--no-psqlrc',
        '--quiet',
        '--set',
        'ON_ERROR_STOP=1',
        '--username',
        'postgres',
        '--dbname',
        'postgres',
        '--file',
        '-',
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let rivalError = '';
    rival.stderr.setEncoding('utf8').on('data', (chunk: string) => (rivalError += chunk));
    const rivalEnd = new Promise<number | null>((resolve) => rival.on('close', resolve));
    rival.stdin.end(
      `SELECT pg_advisory_lock(${builderLock});\n` +
        'BEGIN;\n' +
        'REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC;\n' +
        'DO $$\n' +
        'DECLARE\n' +
        "  deadline timestamptz := clock_timestamp() + interval '60 seconds';\n" +
        'BEGIN\n' +
        '  WHILE NOT EXISTS (SELECT FROM pg_locks l WHERE NOT l.granted\n' +
        '      AND pg_backend_pid() = ANY (pg_blocking_pids(l.pid))) LOOP\n' +
        "    IF clock_timestamp() > deadline THEN RAISE EXCEPTION 'no session waited'; END IF;\n" +
        '    PERFORM pg_sleep(0.05);\n' +
        '  END LOOP;\n' +
        'END\n' +
        '$$;\n' +
        'COMMIT;\n' +
        `SELECT pg_advisory_unlock(${builderLock});\n`,
    );
    const open = () =>
      sql(
        "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'temrax-rival' " +
          "AND state = 'active' AND query LIKE 'DO%'",
      );
    for (let i = 0; i < 100 && open() === '0'; i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(open(), '1', rivalError);
    const e = holder();
    const leaseE = leased(
      await timed('lease while another holder changes the shared rows', () =>
        adapter.lease({ resource, holder: e, deadline: deadline() }),
      ),
    );
    assert.equal(await rivalEnd, 0, rivalError);
    // Four holders at once on the running container: one shared template, four clones.
    const many = [holder(), holder(), holder(), holder()];
    const leases = (
      await timed('four parallel leases', () =>
        Promise.all(many.map((h) => adapter.lease({ resource, holder: h, deadline: deadline() }))),
      )
    ).map(leased);
    assert.equal(new Set(leases.map((found) => found.lease)).size, 4);
    for (const [index, h] of [e, ...many].entries())
      assert.deepEqual(await adapter.release(resource, h, [leaseE, ...leases][index]!.lease), {
        outcome: 'ended',
      });
    assert.deepEqual((await adapter.status(resource)).leases, []);

    // A stopped shared container is started again, never recreated.
    plain(['container', 'stop', container]);
    const d = holder();
    const leaseD = leased(
      await timed('lease after a stop', () =>
        adapter.lease({ resource, holder: d, deadline: deadline() }),
      ),
    );
    assert.equal(
      plain(['container', 'inspect', '--format', '{{.Id}}', container]).trim(),
      containerId,
    );
    // The lease role may mark the database it owns as a template, which PostgreSQL refuses to
    // drop; release clears the mark and still removes the database and the role.
    const marked = await use(
      leaseD,
      'use-d',
      `ALTER DATABASE ${leaseD.lease} WITH IS_TEMPLATE true`,
    );
    t.diagnostic(`the lease role marking its own database as a template: exit ${marked.code}`);
    if (marked.code === 0)
      assert.equal(
        sql(`SELECT datistemplate FROM pg_database WHERE datname = '${leaseD.lease}'`),
        't',
      );
    assert.deepEqual(await adapter.release(resource, d, leaseD.lease), { outcome: 'ended' });
    assert.equal(sql(`SELECT count(*) FROM pg_database WHERE datname = '${leaseD.lease}'`), '0');

    // A container of the same name that is not the adapter's own is never started or changed.
    const port2 = port + 1;
    const foreignId = plain([
      'container',
      'create',
      '--name',
      foreign,
      '--publish',
      `127.0.0.1:${port2}:5432`,
      image,
    ]).trim();
    const other = { ...resource, name: 'toy-other', container: foreign, port: port2 };
    assert.deepEqual(
      await adapter.lease({ resource: other, holder: holder(), deadline: deadline() }),
      {
        outcome: 'refused',
        reason: 'conflict',
      },
    );
    assert.deepEqual(await adapter.status(other), {
      available: false,
      leases: null,
      reason: 'conflict',
    });
    assert.equal(
      plain(['container', 'inspect', '--format', '{{.Id}} {{.State.Status}}', foreign]).trim(),
      foreignId + ' created',
    );

    // The shared container remains, and no credential reached a supervisor record.
    assert.equal(
      plain(['container', 'inspect', '--format', '{{.Id}} {{.State.Status}}', container]).trim(),
      containerId + ' running',
    );
    assert.equal(sql(`SELECT count(*) FROM pg_roles WHERE rolname LIKE 'temrax_r_%'`), '0');
    assert.equal(sql(`SELECT count(*) FROM pg_database WHERE datname ~ '^temrax_[lb]_'`), '0');
    const secrets = [leaseA.environment.PGPASSWORD!, leaseD.environment.PGPASSWORD!];
    const records = filesBelow(join(root, 'jobs'));
    assert.ok(records.length > 0);
    for (const file of records) {
      const text = readFileSync(file, 'latin1');
      for (const secret of secrets) assert.ok(!text.includes(secret), file);
    }
    t.diagnostic(`supervisor records checked: ${records.length}; lanes: ${executions.size}`);
  },
);
