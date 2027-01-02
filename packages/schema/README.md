# @temrax/schema

Versioned JSON schemas and strict parsers for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/schema` holds the published JSON Schema files and zero-I/O parsers for Temrax configurations, router results, verification records, review verdicts, gate decisions, slot state, CI records and observation events. Every reader checks exact schema versions and rejects unknown fields and malformed numeric tokens.

## Entry points

- `@temrax/schema`: router result parsers (`parseResult`, `ResultRefusal`) and schemas for [version 1](https://github.com/temrax/temrax/blob/main/packages/schema/result-v1.schema.json) and [version 3](https://github.com/temrax/temrax/blob/main/packages/schema/result-v3.schema.json).
- `@temrax/schema/work-result`: work-turn result parser (`parseWorkResult`) and [version 2 schema](https://github.com/temrax/temrax/blob/main/docs/design/work-result.md).
- `@temrax/schema/config`: project configuration parser (`parseConfig`) across `config-v1.schema.json` through `config-v12.schema.json` (including `observation.shareResults`, `operation.merge`, `evidence.stack.commands`, `qa.required`, `router.budgetPolicy` and `security.providerData`).
- `@temrax/schema/slot-state`: slot-state parser (`parseSlotState`) and `slot-state-v1.schema.json`.
- `@temrax/schema/verify`: verification record parser (`parseVerifyRecord`) and schemas for plans, approvals, steps, green records, markers, history indexes and aggregate runs ([verify contracts](https://github.com/temrax/temrax/blob/main/docs/design/verify-contracts.md)).
- `@temrax/schema/governance`: review verdict, role result, round grant, gate decision and acceptance record parsers ([governance records](https://github.com/temrax/temrax/blob/main/docs/design/governance-records.md)).
- `@temrax/schema/ci`: CI dispatch, shard result, verify plan, verify run and history run record parsers ([GitHub Actions CI](https://github.com/temrax/temrax/blob/main/docs/design/ci-github-actions.md)).
- `@temrax/schema/router-job-record`, `@temrax/schema/verify-result` and `@temrax/schema/json-text`: router job-record parsers, verification result record parsers and strict JSON/version decoding helpers.
- `@temrax/schema/stack-protocol` and `@temrax/schema/junit`: stack-adapter request/response schemas (versions 1 and 2) and JUnit XML report parser.

## Observer event contract

`@temrax/schema/observer-event` exports `parseObserverEvent` and `parseJournalEntry` for local observation events and journal lines, enforcing schema versions, UTC timestamps, pseudonymized session IDs and strict secret/path filters ([observation contracts](https://github.com/temrax/temrax/blob/main/docs/design/observation-contracts.md#observer-event-version-2)).

How it works inside: [`docs/packages/schema.md`](https://github.com/temrax/temrax/blob/main/docs/packages/schema.md).

Documentation: [Compatibility & published records](https://github.com/temrax/temrax/blob/main/docs/delivery/compatibility.md) · [Limits and budgets](https://github.com/temrax/temrax/blob/main/packages/router/README.md#limits-and-budgets) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
