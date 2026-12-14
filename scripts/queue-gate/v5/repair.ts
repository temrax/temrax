// A broken pinned tool cannot judge its own replacement. Allow only changes to
// the running wrapper, its required workflow and the commit pin. The protected
// base chooses the mode. CI, the queue subject and the next workflow still have to pass.
export function repairOnly(config: unknown, paths: readonly string[]): boolean {
  if (typeof config !== 'object' || config === null || !('operation' in config)) return false;
  const operation = config.operation;
  return (
    typeof operation === 'object' &&
    operation !== null &&
    'mode' in operation &&
    operation.mode === 'single-user' &&
    paths.length > 0 &&
    paths.every(
      (path) =>
        path === 'temrax.pin.json' ||
        path === '.github/workflows/queue-gate.yml' ||
        /^scripts\/queue-gate\/v5\/[a-z][a-z0-9-]*\.ts$/u.test(path),
    )
  );
}
