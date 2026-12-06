// The PostgreSQL side of `postgres-docker`: the scripts `psql` runs inside the shared container
// and the exact reader of their one answer line. Every name derives from a hold's acquisition (32
// lowercase hex digits), so no script contains text from outside Temrax except a password
// verifier the adapter computes. The answer is a JSON object PostgreSQL builds itself
// (`json_build_object`), with its format version inside.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { decodeExternalFormat, type ExternalFormat } from '@temrax/core';
import { readJson } from './json.ts';

export const answerFormat = 'temrax-postgres-1';
/** The one template every lease database is cloned from; built empty under the builder lock. */
export const templateName = 'temrax_template_1';
/**
 * Session advisory lock key of the template builder; PostgreSQL frees it with the session. It also
 * serializes every lease's change to the shared maintenance databases' rows.
 */
export const builderLock = 1952804210;
const acquisitionPattern = /^[0-9a-f]{32}$/u;
const verifierPattern =
  /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/u;
export const leasePattern = /^temrax_l_[0-9a-f]{32}$/u;

function checked(acquisition: string): string {
  if (!acquisitionPattern.test(acquisition)) throw new Error('invalid-acquisition');
  return acquisition;
}
export const leaseDatabase = (acquisition: string): string => 'temrax_l_' + checked(acquisition);
export const buildDatabase = (acquisition: string): string => 'temrax_b_' + checked(acquisition);
/** The login role of one lease: no superuser, no database or role creation, owner of its database. */
export const leaseRole = (acquisition: string): string => 'temrax_r_' + checked(acquisition);
export const applicationName = (acquisition: string): string => 'temrax-' + checked(acquisition);

/**
 * The SCRAM-SHA-256 verifier PostgreSQL stores for `password` (RFC 7677, as `psql`'s `\password`
 * computes it on the client), so the password itself never reaches the server's statements or logs.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16)): string {
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return (
    `SCRAM-SHA-256$4096:${salt.toString('base64')}$` +
    `${storedKey.toString('base64')}:${serverKey.toString('base64')}`
  );
}

function timeouts(milliseconds: number): string {
  const bound = Math.max(1, Math.min(2147483647, Math.floor(milliseconds)));
  return `SET statement_timeout = ${bound};\nSET lock_timeout = ${bound};\n`;
}
const answer = (fields: string): string =>
  `SELECT json_build_object('format', '${answerFormat}', ${fields})::text;\n`;

/** Probe: whether the holder has a lease database, or leftovers of an attempt that ended early. */
export function probeScript(acquisition: string, milliseconds: number): string {
  const exists = (catalog: string, column: string, name: string) =>
    `EXISTS (SELECT FROM ${catalog} WHERE ${column} = '${name}')`;
  return (
    timeouts(milliseconds) +
    answer(
      `'operation', 'probe', 'leased', ${exists('pg_database', 'datname', leaseDatabase(acquisition))}, ` +
        `'leftover', ${exists('pg_database', 'datname', buildDatabase(acquisition))} OR ` +
        exists('pg_roles', 'rolname', leaseRole(acquisition)),
    )
  );
}

/**
 * Lease, run only after a probe found no lease database of the holder: under the builder lock,
 * closes the maintenance databases to everyone but superusers and publishes the template once (build
 * database marked as a template without connections, then renamed in one step); creates the
 * holder's login role with the given verifier and its database as a clone owned by that role,
 * closed to everyone else; and checks the clone against the template and the role's attributes.
 */
export function leaseScript(acquisition: string, milliseconds: number, verifier: string): string {
  const lease = leaseDatabase(acquisition);
  const build = buildDatabase(acquisition);
  const role = leaseRole(acquisition);
  if (!verifierPattern.test(verifier)) throw new Error('invalid-verifier');
  const same =
    `(SELECT count(*) = 2 AND count(DISTINCT jsonb_build_array(encoding, datcollate, datctype, datconnlimit, ` +
    `(SELECT jsonb_agg(jsonb_build_array(s.setrole, s.setconfig) ORDER BY s.setrole) FROM pg_db_role_setting s WHERE s.setdatabase = d.oid))) = 1 ` +
    `FROM pg_database d WHERE datname IN ('${templateName}', '${lease}')) AND ` +
    `(SELECT d.datdba = r.oid AND d.datallowconn AND NOT d.datistemplate AND d.datacl IS NOT NULL ` +
    `AND NOT EXISTS (SELECT FROM aclexplode(d.datacl) a WHERE a.grantee = 0) ` +
    `AND r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole ` +
    `AND NOT r.rolreplication AND NOT r.rolbypassrls ` +
    `AND NOT EXISTS (SELECT FROM pg_stat_activity a WHERE a.datname = '${lease}') ` +
    `FROM pg_database d, pg_roles r WHERE d.datname = '${lease}' AND r.rolname = '${role}')`;
  return (
    timeouts(milliseconds) +
    // Every change to a catalog row that all holders share runs under the builder lock: two
    // holders that REVOKE on the same database rows at once fail with `tuple concurrently updated`.
    `SELECT pg_advisory_lock(${builderLock}) IS NULL AS locked \\gset\n` +
    `REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC;\n` +
    `SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname = '${templateName}' AND datistemplate) AS build \\gset\n` +
    `\\if :build\n` +
    `CREATE DATABASE ${build} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';\n` +
    `ALTER DATABASE ${build} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;\n` +
    `ALTER DATABASE ${build} RENAME TO ${templateName};\n` +
    `\\endif\n` +
    `SELECT pg_advisory_unlock(${builderLock}) AS unlocked \\gset\n` +
    `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${verifier}';\n` +
    // The clone allows no connection until everyone but its owner is shut out.
    `CREATE DATABASE ${lease} TEMPLATE ${templateName} OWNER ${role} ALLOW_CONNECTIONS false;\n` +
    `REVOKE ALL ON DATABASE ${lease} FROM PUBLIC;\n` +
    `ALTER DATABASE ${lease} WITH ALLOW_CONNECTIONS true;\n` +
    answer(`'operation', 'lease', 'built', :'build' = 't', 'same', ${same}`)
  );
}

export type EndOperation = 'cancel' | 'release' | 'reap';
/**
 * Ends a holder's work: terminates its sessions (its application name, its role, or a connection
 * to one of its databases), then drops the build database and, unless cancelling, the lease
 * database and the role; then counts what remains. PostgreSQL refuses to drop a database marked
 * as a template, and a mark can come from a crash between marking and publishing a build, or from
 * the lease role on the database it owns: so the mark of every database about to be dropped is
 * cleared first.
 */
export function endScript(
  operation: EndOperation,
  acquisition: string,
  milliseconds: number,
): string {
  const lease = leaseDatabase(acquisition);
  const build = buildDatabase(acquisition);
  const role = leaseRole(acquisition);
  const sessions =
    `FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND (application_name = ` +
    `'${applicationName(acquisition)}' OR usename = '${role}' OR datname IN ('${lease}', '${build}'))`;
  const databases = operation === 'cancel' ? [build] : [build, lease];
  const counts =
    `'databases', (SELECT count(*) FROM pg_database WHERE datname IN (${databases
      .map((name) => `'${name}'`)
      .join(', ')})), ` +
    (operation === 'cancel'
      ? ''
      : `'roles', (SELECT count(*) FROM pg_roles WHERE rolname = '${role}'), `) +
    `'sessions', (SELECT count(*) ${sessions})`;
  return (
    timeouts(milliseconds) +
    // A role that is going away logs in no more, so nothing reconnects between the steps below.
    (operation === 'cancel'
      ? ''
      : `SELECT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') AS present \\gset\n` +
        `\\if :present\n` +
        `ALTER ROLE ${role} NOLOGIN;\n` +
        `\\endif\n`) +
    `SELECT count(pg_terminate_backend(pid, 5000)) AS terminated ${sessions} \\gset\n` +
    databases
      .map(
        (name, index) =>
          `SELECT EXISTS (SELECT FROM pg_database WHERE datname = '${name}' AND datistemplate) AS marked${index} \\gset\n` +
          `\\if :marked${index}\n` +
          `ALTER DATABASE ${name} WITH IS_TEMPLATE false;\n` +
          `\\endif\n` +
          `DROP DATABASE IF EXISTS ${name} WITH (FORCE);\n`,
      )
      .join('') +
    (operation === 'cancel' ? '' : `DROP ROLE IF EXISTS ${role};\n`) +
    answer(`'operation', '${operation}', ${counts}`)
  );
}

/** Status: the lease databases that exist, read only. */
export function statusScript(milliseconds: number): string {
  return (
    timeouts(milliseconds) +
    answer(
      `'operation', 'status', 'leases', (SELECT coalesce(json_agg(datname ORDER BY datname), '[]'::json) ` +
        `FROM pg_database WHERE datname ~ '^temrax_l_[0-9a-f]{32}$')`,
    )
  );
}

export type PostgresAnswer =
  | { readonly operation: 'probe'; readonly leased: boolean; readonly leftover: boolean }
  | { readonly operation: 'lease'; readonly built: boolean; readonly same: boolean }
  | { readonly operation: 'cancel'; readonly databases: number; readonly sessions: number }
  | {
      readonly operation: 'release' | 'reap';
      readonly databases: number;
      readonly roles: number;
      readonly sessions: number;
    }
  | { readonly operation: 'status'; readonly leases: readonly string[] };

function keysAre(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('answer-count');
  return value;
}
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('answer-flag');
  return value;
}
function decodeVersion1(text: string): PostgresAnswer {
  const value = readJson(text, { integers: true });
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('answer-shape');
  const record = value as Record<string, unknown>;
  const operation = record.operation;
  if (operation === 'probe' && keysAre(record, ['format', 'operation', 'leased', 'leftover']))
    return { operation, leased: flag(record.leased), leftover: flag(record.leftover) };
  if (operation === 'lease' && keysAre(record, ['format', 'operation', 'built', 'same']))
    return { operation, built: flag(record.built), same: flag(record.same) };
  if (operation === 'cancel' && keysAre(record, ['format', 'operation', 'databases', 'sessions']))
    return { operation, databases: count(record.databases), sessions: count(record.sessions) };
  if (
    (operation === 'release' || operation === 'reap') &&
    keysAre(record, ['format', 'operation', 'databases', 'roles', 'sessions'])
  )
    return {
      operation,
      databases: count(record.databases),
      roles: count(record.roles),
      sessions: count(record.sessions),
    };
  if (operation === 'status' && keysAre(record, ['format', 'operation', 'leases'])) {
    const leases = record.leases;
    if (
      !Array.isArray(leases) ||
      !leases.every((name) => typeof name === 'string' && leasePattern.test(name))
    )
      throw new Error('answer-leases');
    return { operation, leases: [...(leases as string[])] };
  }
  throw new Error('answer-shape');
}
const formats: readonly ExternalFormat<PostgresAnswer>[] = [
  { version: answerFormat, decode: decodeVersion1 },
];

/**
 * Reads `psql`'s whole output: exactly one JSON line, no repeated member, every number a plain
 * non-negative integer, whose `format` is a registered version.
 */
export function readAnswer(stdout: string): PostgresAnswer {
  if (!stdout.endsWith('\n') || stdout.indexOf('\n') !== stdout.length - 1)
    throw new Error('answer-lines');
  const text = stdout.slice(0, -1);
  const value = readJson(text, { integers: true });
  const format =
    typeof value === 'object' && value !== null && Object.hasOwn(value, 'format')
      ? (value as { format: unknown }).format
      : undefined;
  if (typeof format !== 'string') throw new Error('answer-format');
  return decodeExternalFormat({ version: format }, text, formats);
}
