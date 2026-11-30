# Pricing

<!-- prettier-ignore -->
| ID | Requirement | Priority | Release and phase | Acceptance | Architecture |
| --- | --- | --- | --- | --- | --- |
| REQ-PRICE-001 | Share one dated, schema-defined price catalog file between Routing and Observation. Allow catalog updates independently of code. | Must | V1 · P1 | Check a hand-calculated example against the catalog and validate its schema under claim 8. | [0002](../architecture/adr/0002-modules-and-dependencies.md) |
| REQ-PRICE-002 | Account for cache tiers and long context and report API-equivalent cost separately from the amount paid. | Must | V1 · P1 | Test hand-calculated rates for each cache tier and for long context. | [0013](../architecture/adr/0013-fail-open-observer.md) |
| REQ-PRICE-003 | Report cost as unknown for a model without a catalog entry. Never count it as zero. | Must | V1 · P1 | Compare known usage with and without a rate against hand-determined expectations. | [0013](../architecture/adr/0013-fail-open-observer.md) |
