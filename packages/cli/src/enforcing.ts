import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';

const PREFIX = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/u;
const MAX_PREFIXES = 64;
const MAX_PREFIX_LENGTH = 256;

/** The enforcing path prefixes: relative paths of plain segments, each named once. */
export function enforcingValues(options: ParsedOptions): readonly string[] {
  const prefixes = options.values('--enforcing');
  const plain = (prefix: string) =>
    prefix.length <= MAX_PREFIX_LENGTH &&
    PREFIX.test(prefix) &&
    prefix
      .replace(/\/$/u, '')
      .split('/')
      .every((segment) => segment !== '.' && segment !== '..');
  if (prefixes.length > MAX_PREFIXES || !prefixes.every(plain))
    throw new CliRefusal('invalid_option', 'option --enforcing takes a relative path prefix');
  if (new Set(prefixes).size !== prefixes.length)
    throw new CliRefusal('invalid_option', 'option --enforcing names a prefix twice');
  return prefixes;
}

/**
 * In self-hosting, the pinned source installation carries the queue wrapper. Resolve its list
 * relative to this tool before any candidate code runs. The distributed CLI has no wrapper and
 * takes the caller's prefixes on the command line, just as the gate does.
 */
export async function verifyEnforcing(options?: ParsedOptions): Promise<readonly string[]> {
  const prefixes = options ? enforcingValues(options) : [];
  if (prefixes.length > 0 || !import.meta.url.endsWith('.ts')) return prefixes;
  const wrapper = new URL('../../../scripts/queue-gate/v5/enforcing.ts', import.meta.url);
  const { ENFORCING } = await import(wrapper.href);
  return ENFORCING;
}
