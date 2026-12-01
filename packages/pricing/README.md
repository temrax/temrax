# Price catalog and cost estimate

`@temrax/pricing` holds the dated price catalog shared by routing and observation, and the cost
arithmetic over it. It reads no files and makes no network calls. Valuation of results is not part
of it.

## Catalog

`price-catalog.json` is data next to the code; a catalog update changes no code. Version 1 is
described by `price-catalog-v1.schema.json`: `schemaVersion` 1 and `models`, one entry per model
id. Each entry names its `provider` (`openai` or `anthropic`), its rates in USD per million tokens,
the `source` page (https) and the date `retrievedAt` it was read. A cache group is optional but all
or nothing: OpenAI cache reads, 30-minute and 12-hour writes and the long-context rates above
`thresholdInputTokens`; Anthropic cache reads, 5-minute and 1-hour writes. `promptThreshold` holds
the rates of a request whose prompt is above its token count.

- `parseCatalog(text)` checks catalog text at a file or process boundary; `checkCatalog(value)`
  checks a decoded document. Every entry is checked. A refusal is a `CatalogRefusal` with the code
  `invalid_json`, `invalid_document` or `unsupported_version` (an integer version other than 1).
  Unknown fields are refused. A changed field meaning needs a new version.
- `bundledCatalog` is the shipped catalog, checked when the module loads.
- `priceEntry(catalog, model)` returns the entry or `null`; `modelProvider` returns its provider
  or `null`. A model without an entry has no price, never a price of 0.

## Cost

Usage uses the provider-neutral form of `Usage`: `input_tokens` counts every prompt token, cache
reads and writes included; `output_tokens` includes reasoning tokens. Tokens × rate per million is
micro-USD; amounts are rounded to whole micro-USD.

- `turnCost(usage, rates)` prices all input at the input rate (the uncached figure), or `null`
  without usage.
- `costEstimate(usage, rates, { scope, upward })` gives the cache-aware range: `exact` when cache
  reads and writes are known, the writes split into tiers (or none), and long context is
  excluded; `interval` when writes lack their split, only reads are known, or long-context rates
  are possible; `interval-wide` without cache details. A token of unknown kind is priced at the
  lowest rate it may have for `minUsd` and at the highest for `maxUsd`, so the range holds the
  real amount. Scope `day` sums many responses and does not assess long context. A split without
  its write count is inconsistent. A note says why no estimate exists:
  `USAGE_MISSING`, `CACHE_PRICES_MISSING` or `USAGE_INCONSISTENT`.
- `estimateRates(entry)` gives the rates `costEstimate` reads. An Anthropic entry carries its
  5-minute writes in the shorter tier (`ttl_30m_tokens`) and its 1-hour writes in the longer tier
  (`ttl_12h_tokens`) and has no long-context surcharge.
- `attemptCost(usage, entry, billing)` reports the API-equivalent amount and the amount paid side
  by side. The API equivalent is exact when the estimate is exact, otherwise the top of the range,
  so it is never below the API price. Under `subscription` billing the amount
  paid is 0; under `api` billing it is the exact amount or `null` when only a range is known. A
  missing entry, a missing or inconsistent usage and a prompt above `promptThreshold` leave the
  API equivalent `null`; a missing entry leaves both amounts `null`.
