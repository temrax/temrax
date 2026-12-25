# @temrax/runner-node

Node.js built-in test runner plugin (`node --test`) for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/runner-node` works with `@temrax/stack-node` to discover Node test files, run `node --test` with Node's built-in JUnit reporter (`--test-reporter=junit`) and read per-case results.

How it works inside: [`docs/packages/runner-node.md`](https://github.com/temrax/temrax/blob/main/docs/packages/runner-node.md).

Documentation: [Node stack design](https://github.com/temrax/temrax/blob/main/docs/design/stack-node.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
