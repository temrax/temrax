# @temrax/gate

Merge-gate decision logic for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/gate` is a pure decision library with no filesystem, process or network access. Given a pull request's base configuration, changed paths, verification results, review verdicts and required acceptances, it decides whether the exact commit may merge.

## Key exports

- `deriveRequired({ contract, config, changed })`: computes the required review roles and acceptances from the base configuration, optional contract head and changed paths.
- `judgeDelivery(input, config)`: evaluates verification results, review verdicts and acceptances against the required set, returning the decision (`merge` or `block`), disclosures and structured reason codes.
- `reasonCodes`: lists every structured reason code a gate decision can report.

How it works inside: [`docs/packages/gate.md`](https://github.com/temrax/temrax/blob/main/docs/packages/gate.md).

Documentation: [Merge gate design](https://github.com/temrax/temrax/blob/main/docs/design/gate.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
