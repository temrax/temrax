# Router result contract

`@temrax/schema` exposes `parseResult(text: string): Result`, a discriminated TypeScript union, and `./result-v1.schema.json` for other readers. The parser accepts JSON text from a file or process. It returns a fresh validated value or throws `ResultRefusal` with code `invalid_json`, `invalid_document` or `unsupported_version`. Only an explicit positive integer outside the supported versions is an unknown version. Parsing has no file or network effects.

Version 1 records `schemaVersion`, job identifier, operation, route, technical status, binding and ordered attempts. A binding identifies the base and candidate by full Git object IDs, the diff, sent view and request by SHA-256, and the permitted attachments by their SHA-256 digests. A dispatched attempt requires a binding. Each attempt identifies the applied model and effort, channel, input/output token counts and cost in USD. Unknown usage and cost are explicitly null. A completed call has a binding and at least one attempt. An early technical refusal may have neither.

- A completed review carries the canonical verdict line for `APPROVE` or `REQUEST_CHANGES` and nonnegative counts for blocker, major and minor findings.
- Completed QA and role calls carry the report state `finished`, `owner_needed` or `blocked`. The technical status stays `finished` in all three cases.
- A technical refusal has status `blocked` and a machine-readable cause. It carries no actionable verdict or domain state. Unknown fields and mixed variants are refused.

JSON Schema is the authority. A dependency-free reader evaluates the closed set of assertions used by the bundled schema. Hand-written types keep the public discriminants readable and avoid a generator in the build. Contract tests exercise typed examples, schema assertions and independently specified acceptance/refusal pairs. Producers and consumers pin fixtures to the version they exercised. A change that invalidates a previously valid instance or changes a field's meaning requires a higher integer version. Retain the v1 reader and historical examples when adding a version.
