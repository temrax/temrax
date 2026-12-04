// The project's own TypeScript compiler (REQ-STACK-007, record 0001 decision 7): found by Node's
// resolver from the project's root, never Temrax's own compiler. The static check runs its `tsc`
// launcher with the project's Node; a compiler outside the checkout, or one whose launcher path
// the argument grammar cannot carry, gives no step and the check is unknown, never passed.
import { findPackageBin, type PackageBin } from '@temrax/core/project-files';

export { isInside } from '@temrax/core/project-files';
export type ProjectCompiler = PackageBin;

/** The `tsc` launcher of the `typescript` package the project's root resolves to. */
export function findProjectCompiler(root: string): ProjectCompiler {
  return findPackageBin(root, 'typescript', 'tsc');
}
