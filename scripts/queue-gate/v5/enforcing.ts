// The enforcing paths behind `ci-gate` (`docs/design/queue-gate.md`, "The enforcing paths behind
// ci-gate"): the scripts and workflows that enforce this repository's rules without being rule
// paths of the product's guard. The list lives with the wrapper at the workflow's own commit, so a
// candidate cannot shorten it; the pinned gate's content check takes it as `--enforcing`. A prefix
// that ends in `/` covers its folder, any other exactly one path.

export const ENFORCING: readonly string[] = [
  '.github/workflows/',
  '.githooks/',
  'scripts/ci/',
  'scripts/pinned-review.ts',
  'scripts/pinned-gate.ts',
  'scripts/checked-gh.ts',
  'scripts/queue-gate/',
  'scripts/contract-head.ts',
  'scripts/gh-guard.ts',
];
