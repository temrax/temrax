# @temrax/pricing

Model price catalog and token cost valuation for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/pricing` ships the dated model price catalog (`price-catalog.json`) shared by `@temrax/router` and `@temrax/observer` and computes exact or bounded USD cost estimates from token usage without filesystem or network I/O.

## Key exports

- **Catalog:** `bundledCatalog`, `parseCatalog(text)`, `checkCatalog(value)`, `priceEntry(catalog, model)` and `modelProvider(catalog, model)` with schemas for [version 1](https://github.com/temrax/temrax/blob/main/packages/pricing/price-catalog-v1.schema.json) (`openai`, `anthropic`) and [version 2](https://github.com/temrax/temrax/blob/main/packages/pricing/price-catalog-v2.schema.json) (adding `google`).
- **Routing cost estimates:** `turnCost`, `costEstimate`, `estimateRates`, `attemptCost` and `readGoogleUsage` compute micro-USD cost ranges and separate API-equivalent amounts from amounts actually billed.
- **Observation valuation:** `valueResponse`, `valueAttempt`, `sumValuations` and `formatUsd` compute exact or bounded nano-USD totals (`bigint`) and report missing prices or usage explicitly instead of treating them as zero.

How it works inside: [`docs/packages/pricing.md`](https://github.com/temrax/temrax/blob/main/docs/packages/pricing.md).

Documentation: [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
