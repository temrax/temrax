# @temrax/runner-playwright

Playwright test runner plugin (`playwright test`) for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/runner-playwright` works with `@temrax/stack-node` to list Playwright tests (`playwright test --list --reporter=json`), run them with retries disabled and read per-case JSON results and snapshot evidence.

How it works inside: [`docs/packages/runner-playwright.md`](https://github.com/temrax/temrax/blob/main/docs/packages/runner-playwright.md).

Documentation: [Stack runners design](https://github.com/temrax/temrax/blob/main/docs/design/stack-runners.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
