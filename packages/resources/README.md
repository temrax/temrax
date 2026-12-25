# @temrax/resources

Managed test resource providers (`none` and `postgres-docker`) for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/resources` implements the `ResourceAdapter` interface from `@temrax/core/execution` so supervised verification runs can lease isolated resources through `@temrax/slots`.

## Providers

- `@temrax/resources/none` (`noneAdapter()`): no-op resource provider with an empty run environment.
- `@temrax/resources/postgres-docker` (`postgresDockerAdapter(options)`): manages one labeled PostgreSQL container per configured resource (PostgreSQL 14+ and Docker Engine API 1.44), creates a dedicated database and least-privilege login role per lease, passes `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` and `DATABASE_URL` into the run environment without persisting them, and cleans up roles, sessions and databases on release, cancel or reap.

How it works inside: [`docs/packages/resources.md`](https://github.com/temrax/temrax/blob/main/docs/packages/resources.md).

Documentation: [Slot contracts](https://github.com/temrax/temrax/blob/main/docs/design/slot-contracts.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
