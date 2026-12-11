import { createHash } from 'node:crypto';

/** SHA-256 of the text's UTF-8 bytes (or of the bytes given), as 64 lowercase hex digits. */
export function sha256(value: string | Uint8Array): string {
  const hash = createHash('sha256');
  return (typeof value === 'string' ? hash.update(value, 'utf8') : hash.update(value)).digest(
    'hex',
  );
}

// A domain label keeps each pseudonym apart from every other digest of the same value.
export type PseudonymDomain = 'session' | 'path' | 'identifier' | 'inbox-gap' | 'inbox-conflict';

/** A stable pseudonym of a value: the same value in the same domain gives the same digest. */
export function pseudonym(domain: PseudonymDomain, value: string): string {
  return sha256(`temrax-observer:${domain}:v1\n${value}`);
}
