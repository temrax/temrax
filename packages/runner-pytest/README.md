# @temrax/runner-pytest

pytest runner plugin for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/runner-pytest` works with `@temrax/stack-python` to collect Python test cases (`pytest --collect-only`), run `python -m pytest --rootdir=. --junitxml=<report>` and compare the reported test cases against the collected list.

How it works inside: [`docs/packages/runner-pytest.md`](https://github.com/temrax/temrax/blob/main/docs/packages/runner-pytest.md).

Documentation: [Python stack design](https://github.com/temrax/temrax/blob/main/docs/design/stack-python.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
