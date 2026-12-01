/** Node must not replace an input code unit before the OS resolves a policy path. */
export function isPathText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed();
}

/** Preserve every native byte or refuse: replacement would change the observed identity. */
export function decodeNativePath(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
