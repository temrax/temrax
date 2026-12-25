For contributors and integrators reading `@temrax/pricing` internals. Most users install [`temrax`](../../packages/cli/README.md).

# Price catalog and cost estimate

`@temrax/pricing` holds the dated price catalog shared by routing and observation, the cost
arithmetic over it, and the valuation of observed usage. It reads no files, makes no network calls
and imports no other Temrax package.

## Catalog

`price-catalog.json` ships with the package. The reader accepts the original
[`openai` and `anthropic` entries](../../packages/pricing/price-catalog-v1.schema.json) and
[version 2](../../packages/pricing/price-catalog-v2.schema.json), which also supports `google`.
`catalogSchema` describes the bundled version. Each model entry lists its provider, USD rates per million tokens,
the `source` page (https) and the date `retrievedAt` it was read. A cache group is optional but all
or nothing: OpenAI cache reads, 30-minute and 12-hour writes and the long-context rates above
`thresholdInputTokens`; Anthropic cache reads, 5-minute and 1-hour writes. `promptThreshold` holds
the rates of a request whose prompt is above its token count.

Google entries require the exact response identifiers in `modelVersions`, allowed
[`thinkingLevels`](https://aistudio.google.com/docs/thinking?generate-content=true) and the
[per-request output limit](https://aistudio.google.com/docs/long-decode?generate-content=true).
Reviews cap combined thinking and output at 32,768 tokens. The reservation allows for
[implicit cache writes](https://aistudio.google.com/docs/caching?generate-content=true)
at the announced January 2027 rate on every uncached token. This is conservative before
the surcharge takes effect. The [tier multipliers](https://aistudio.google.com/docs/pricing)
let the router account for an unexpected service tier before stopping.

- `parseCatalog(text)` checks catalog text at a file or process boundary; `checkCatalog(value)`
  checks a decoded document. Every entry is checked. A refusal is a `CatalogRefusal` with the code
  `invalid_json`, `invalid_document` or `unsupported_version` (an integer version above 2).
  Unknown fields are refused. A changed field meaning needs a new version.
- `bundledCatalog` is the shipped catalog, checked when the module loads.
- `priceEntry(catalog, model)` returns the entry or `null`; `modelProvider` returns its provider
  or `null`. A model without an entry has no price, never a price of 0.

## Cost

`readGoogleUsage(metadata, charge)` checks
[response counters](https://aistudio.google.com/api-reference/generate-content).
One missing count takes the remainder of the total at its own rate. Multiple missing counts
require a zero remainder. A safety stop can establish the input charge from prompt and
cache counts alone. A free response keeps its measured counts. The billable counts
alone determine the API equivalent. A Google payment is unknown except for a known zero.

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
  paid is `null`: a subscription call may be included in the plan or billed as extra usage, and
  nothing in the call says which. Under `api` billing it is the exact amount or `null` when only
  a range is known. A missing entry, a missing or inconsistent usage and a prompt above
  `promptThreshold` leave the API equivalent `null`; a missing entry leaves both amounts `null`.

## Valuation

Valuation prices observed usage in nano-USD (10⁻⁹ USD) as `bigint`, with integer arithmetic only: a
rate or recorded amount is taken at its exact value with nine decimal places (`toNano`; a value that
needs more places, or is not below one million, where a double can no longer hold nine decimals, is
no rate), tokens × rate per million is summed exactly, and each valuation is
rounded once to whole nano-USD (half up when exact; down for the lower and up for the upper bound of
an interval). `formatUsd(nano)` writes an amount as USD text with nine decimal places.

The usage is `{ provider, model, tokens }` with the five neutral counts `input`, `cachedInput`,
`cacheWrite`, `output` and `reasoning`, each a safe integer of at least 0 or `null` (not reported),
and no other member. The provider must be the catalog entry's. Parts must lie within their totals.

- `valueResponse(catalog, usage)` values one model response. The response's prompt decides its tier
  for the whole response: above `longContext.thresholdInputTokens` the long-context rates, above
  `promptThreshold.inputTokens` the prompt-threshold rates, otherwise the standard rates; both at
  once is a gap, since the catalog does not say how they combine. Each token is priced at the rate
  of its kind in that tier: plain input, cache reads, cache writes, output, reasoning (a higher tier
  prices reasoning at its output rate only where the entry prices reasoning like output). A token
  whose kind the usage leaves open (cache writes, whose tier no source reports; an unreported part)
  may take any rate its kind allows, so the result is an `interval` from its lowest to its highest
  rate; otherwise it is `exact`. The result names the tier and the entry's `retrievedAt`.
- `valueAttempt(catalog, { usage, recordedUsd, costCoverage })` values a router attempt from its summed usage, for
  use only where no per-response usage of that attempt exists. A partial Google estimate gives
  a lower bound on the total API equivalent. Its recorded subtotal includes only the priced
  requests. To obtain a floor, subtract the maximum possible cache surcharge on the measured
  input and a micro-USD for rounding, stopping at zero. The observer recovers the coverage
  from the gap ID for `attempt-<n>-partial-cost`.
  A whole attempt gives an upper bound. The usage is read and checked as a response's is (unknown model, missing usage
  and missing rates are gaps), and a sum above two tier thresholds is a gap, since one response may
  have reached both. The bound is the highest amount the summed tokens can cost at the standard
  rates and at the tier the sum passed (`source: 'usage'`). A recorded amount narrows that bound
  (`source: 'recorded'`) only where the router's own calculation covers every rate the tokens may
  take: the router prices the sum like `costEstimate`, every output token at the output rate, so an
  entry whose reasoning rate is above its output rate keeps the usage's bound; and it records whole
  micro-USD, rounded to the nearest when exact and up for a range, so the narrowed bound is the
  recorded amount plus half a micro-USD, never above the usage's bound. Google estimates already
  round up for unknown writes. A recorded amount more than
  one micro-USD above the usage's bound contradicts its usage (`invalid_amount`). The recorded
  amount carries the rates of the catalog the router priced with. `longContext` is `possible` when the summed input passed a tier
  threshold: the bound then prices every token at the higher tier, although single responses may
  have stayed below it, an overstatement the report names; otherwise `excluded`.
- `sumValuations(valuations)` sums the valued parts and counts every gap beside the amount by its
  reason. It reads each valuation by its exact shape (amounts are `bigint` of at least 0, an exact
  valuation has equal bounds, a gap names a known reason) and throws a `TypeError` for any other.
  A subtotal lacks complete billable usage. It adds a `missing_usage` gap, sets `method` to `lower` and leaves `maxNano` unknown.
  Only guaranteed minima contribute to this lower bound. The report shows the minimum. The short
  measurement line has no lower-bound format and marks the total unknown with partial coverage.
  Otherwise the method is `upper` when any part asserts only an upper bound (then `minNano` is
  `null`), `interval` when any part is an interval, `exact` otherwise, `null` when nothing was
  valued.

A gap is `{ status: 'gap', reason }`, never an amount of 0: `model_not_in_catalog`,
`provider_mismatch`, `missing_usage` (incomplete measured or billable counts), `invalid_usage` (a usage or count of
the wrong shape, or parts beyond their totals), `missing_rate` (tokens that hold a count but whose
rate the catalog does not state, or is not exact at nano precision; a sum above two tier
thresholds; a catalog entry whose provider, date or tier groups have another shape) and
`invalid_amount` (a recorded amount that is not a number exact at nano precision, or lies more than
one micro-USD above the bound of its usage). A part with a count of 0 needs no rate.

The catalog records the date each entry's rates were read, without the period they
applied, so every response is valued at the entry's current rates and the result names that date.
Only token prices are valued; per-session charges such as containers are not.
