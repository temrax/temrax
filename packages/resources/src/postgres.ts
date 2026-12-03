// The PostgreSQL side of `postgres-docker`: the scripts `psql` runs inside the shared container
// and the exact reader of their one answer line. Every name derives from a hold's acquisition (32
// lowercase hex digits), so no script contains text from outside Temrax. The answer is a JSON
// object PostgreSQL builds itself (`json_build_object`), with its format version inside.
import { decodeExternalFormat, type ExternalFormat } from '@temrax/core';

export const answerFormat = 'temrax-postgres-1';
/** The one template every lease database is cloned from; built empty under the builder lock. */
export const templateName = 'temrax_template_1';
/** Session advisory lock key of the template builder; PostgreSQL frees it with the session. */
const builderLock = 1952804210;
const acquisitionPattern = /^[0-9a-f]{32}$/u;
export const leasePattern = /^temrax_l_[0-9a-f]{32}$/u;

function checked(acquisition: string): string {
  if (!acquisitionPattern.test(acquisition)) throw new Error('invalid-acquisition');
  return acquisition;
}
export const leaseDatabase = (acquisition: string): string => 'temrax_l_' + checked(acquisition);
export const buildDatabase = (acquisition: string): string => 'temrax_b_' + checked(acquisition);
export const applicationName = (acquisition: string): string => 'temrax-' + checked(acquisition);

function timeouts(milliseconds: number): string {
  const bound = Math.max(1, Math.min(2147483647, Math.floor(milliseconds)));
  return `SET statement_timeout = ${bound};\nSET lock_timeout = ${bound};\n`;
}
const answer = (fields: string): string =>
  `SELECT json_build_object('format', '${answerFormat}', ${fields})::text;\n`;

/**
 * Lease: refuses an existing lease database; otherwise publishes the template once under the
 * builder lock (build database marked as a template, then renamed in one step) and clones the
 * lease database from it, comparing owner, access list, encoding, locale, connection limit and
 * role settings of both.
 */
export function leaseScript(acquisition: string, milliseconds: number): string {
  const lease = leaseDatabase(acquisition);
  const build = buildDatabase(acquisition);
  return (
    timeouts(milliseconds) +
    `SELECT EXISTS (SELECT FROM pg_database WHERE datname = '${lease}') AS leased \\gset\n` +
    `\\if :leased\n` +
    answer(`'operation', 'lease', 'state', 'exists', 'built', false, 'same', false`) +
    `\\else\n` +
    `SELECT pg_advisory_lock(${builderLock}) IS NULL AS locked \\gset\n` +
    `SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname = '${templateName}' AND datistemplate) AS build \\gset\n` +
    `\\if :build\n` +
    `CREATE DATABASE ${build} TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C';\n` +
    `ALTER DATABASE ${build} WITH IS_TEMPLATE true ALLOW_CONNECTIONS false;\n` +
    `ALTER DATABASE ${build} RENAME TO ${templateName};\n` +
    `\\endif\n` +
    `SELECT pg_advisory_unlock(${builderLock}) AS unlocked \\gset\n` +
    `CREATE DATABASE ${lease} TEMPLATE ${templateName};\n` +
    answer(
      `'operation', 'lease', 'state', 'created', 'built', :'build' = 't', 'same', ` +
        `(SELECT count(*) = 2 AND count(DISTINCT jsonb_build_array(datdba, datacl, encoding, datcollate, datctype, datconnlimit, ` +
        `(SELECT jsonb_agg(jsonb_build_array(s.setrole, s.setconfig) ORDER BY s.setrole) FROM pg_db_role_setting s WHERE s.setdatabase = d.oid))) = 1 ` +
        `FROM pg_database d WHERE datname IN ('${templateName}', '${lease}'))`,
    ) +
    `\\endif\n`
  );
}

export type EndOperation = 'cancel' | 'release' | 'reap';
/**
 * Ends a holder's work: terminates its sessions (its application name, or a connection to one of
 * its databases), drops its build database and, unless cancelling, its lease database; then counts
 * what remains.
 */
export function endScript(
  operation: EndOperation,
  acquisition: string,
  milliseconds: number,
): string {
  const lease = leaseDatabase(acquisition);
  const build = buildDatabase(acquisition);
  const sessions =
    `FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND ` +
    `(application_name = '${applicationName(acquisition)}' OR datname IN ('${lease}', '${build}'))`;
  const dropped = operation === 'cancel' ? [build] : [build, lease];
  return (
    timeouts(milliseconds) +
    `SELECT count(pg_terminate_backend(pid, 5000)) AS terminated ${sessions} \\gset\n` +
    dropped.map((name) => `DROP DATABASE IF EXISTS ${name} WITH (FORCE);\n`).join('') +
    answer(
      `'operation', '${operation}', 'databases', (SELECT count(*) FROM pg_database WHERE datname IN (${dropped
        .map((name) => `'${name}'`)
        .join(', ')})), 'sessions', (SELECT count(*) ${sessions})`,
    )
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
  | {
      readonly operation: 'lease';
      readonly state: 'exists' | 'created';
      readonly built: boolean;
      readonly same: boolean;
    }
  | { readonly operation: EndOperation; readonly databases: number; readonly sessions: number }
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
function decodeVersion1(text: string): PostgresAnswer {
  const value: unknown = JSON.parse(text);
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('answer-shape');
  const record = value as Record<string, unknown>;
  const operation = record.operation;
  if (
    operation === 'lease' &&
    keysAre(record, ['format', 'operation', 'state', 'built', 'same']) &&
    (record.state === 'exists' || record.state === 'created') &&
    typeof record.built === 'boolean' &&
    typeof record.same === 'boolean'
  )
    return { operation, state: record.state, built: record.built, same: record.same };
  if (
    (operation === 'cancel' || operation === 'release' || operation === 'reap') &&
    keysAre(record, ['format', 'operation', 'databases', 'sessions'])
  )
    return { operation, databases: count(record.databases), sessions: count(record.sessions) };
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

/** Reads `psql`'s whole output: exactly one JSON line whose `format` is a registered version. */
export function readAnswer(stdout: string): PostgresAnswer {
  if (!stdout.endsWith('\n') || stdout.indexOf('\n') !== stdout.length - 1)
    throw new Error('answer-lines');
  const text = stdout.slice(0, -1);
  const value: unknown = JSON.parse(text);
  const format =
    typeof value === 'object' && value !== null && Object.hasOwn(value, 'format')
      ? (value as { format: unknown }).format
      : undefined;
  if (typeof format !== 'string') throw new Error('answer-format');
  return decodeExternalFormat({ version: format }, text, formats);
}
