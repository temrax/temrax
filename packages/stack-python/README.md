# @temrax/stack-python

Python stack adapter for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/stack-python` inspects Python repositories for `temrax verify`. Paired with `@temrax/runner-pytest`, it plans pytest discovery (`--collect-only`) and JUnit test runs using the project's Python environment, without executing project code during planning.

How it works inside: [`docs/packages/stack-python.md`](https://github.com/temrax/temrax/blob/main/docs/packages/stack-python.md).

Documentation: [Python stack design](https://github.com/temrax/temrax/blob/main/docs/design/stack-python.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
