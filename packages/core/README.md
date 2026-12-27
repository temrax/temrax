# @temrax/core

Shared core library for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/core` provides shared interfaces and pure helpers used across Temrax packages: configuration loading, path-access checks, environment probes, workspace discovery, and the contracts for stack adapters, runner plugins, execution slots, observation stores, VCS adapters and CI adapters.

## Entry points

- `@temrax/core`: path-access decisions (`checkRestrictedAccess`), result readers (`readResultMessage`, `readResultFile`), external-format decoding and environment probe runners.
- `@temrax/core/config`: configuration loading and resolution ([configuration guide](https://github.com/temrax/temrax/blob/main/packages/core/CONFIGURATION.md)).
- `@temrax/core/observation`: telemetry source and append-only journal storage interfaces (`TelemetrySource`, `ObservationDestination`).
- `@temrax/core/execution`: resource lease and slot backend interfaces (`ResourceAdapter`, `SlotBackend`, `executionSettings`, `bindResources`).
- `@temrax/core/evidence`: stack adapter transport, runner plugin, marker store and content-addressed evidence store interfaces ([verify contracts](https://github.com/temrax/temrax/blob/main/docs/design/verify-contracts.md)).
- `@temrax/core/ci`: provider-neutral CI adapter interface (`CiAdapter`, [CI design](https://github.com/temrax/temrax/blob/main/docs/design/ci-github-actions.md)).
- `@temrax/core/vcs`: pull-request, review-report and merge-queue VCS interface ([VCS contracts](https://github.com/temrax/temrax/blob/main/docs/design/vcs-contracts.md)).
- `@temrax/core/project-files` & `@temrax/core/workspaces`: checkout path containment, package binary resolution and literal workspace readers ([stack runners](https://github.com/temrax/temrax/blob/main/docs/design/stack-runners.md)).

How it works inside: [`docs/packages/core.md`](https://github.com/temrax/temrax/blob/main/docs/packages/core.md).

Documentation: [Core design](https://github.com/temrax/temrax/blob/main/docs/design/core-p1.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
