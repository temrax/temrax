# @temrax/runner-vitest

Vitest runner plugin (`vitest run`) for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/runner-vitest` works with `@temrax/stack-node` to list Vitest cases (`vitest list --json`), run `vitest run` with JUnit and JSON reporters and verify that every listed test case ran and passed without retries.

How it works inside: [`docs/packages/runner-vitest.md`](https://github.com/temrax/temrax/blob/main/docs/packages/runner-vitest.md).

Documentation: [Stack runners design](https://github.com/temrax/temrax/blob/main/docs/design/stack-runners.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
