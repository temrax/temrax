# Changelog

All notable changes to the published Temrax packages are recorded here: the CLI `temrax` and the
`@temrax/*` packages it ships with. Each release gets a section `## <version>` with the date of its
tag; a release of 0.x may break compatibility only in a new minor version, and every break names
how to move over. Nothing has been published yet.

## Unreleased

### Added

- `@temrax/router`: one operation (`review`, `qa`, `role`) routed to a model through the providers
  `openai-agents-api`, `claude-cli` and `codex-cli`, with a billing rule, a fallback only on
  unavailability, key names from configuration and redacted key values.
- `@temrax/router`: the OpenAI channel (`openai-agents-api`) runs the Responses API without storage
  and keeps the job budget with the usage the provider reports for each model response.
- `@temrax/router`: a review view built from verified Git objects with visible omissions; the data
  release (exclusions, secret patterns, read profiles, profile probe) holds on every route, billing
  switch and fallback.
- `@temrax/router`: `result.json` per job, verdict and finding parsing, and the `qa` writing job
  under the restricted-writer rule.
- `@temrax/supervisor`: supervised jobs with a confirmed end on Windows, Linux and WSL.
- `@temrax/schema`, `@temrax/core`, `@temrax/pricing`: the `result.json` and configuration
  schemas, the restricted-access rule, the configuration loader, the price catalog and cost
  estimate.
- Release tooling: the shipped packages carry `.js` and `.d.ts`; the build compares the
  declarations of TypeScript 7 with those of 5.9.3; a dry run shows exactly what a publish would
  ship; publishing runs from CI through npm trusted publishing.
- `@temrax/supervisor` on Windows: the keeper is `keeper.py`, run by the unchanged, signed
  `python.exe` of the pinned CPython embeddable runtime from the platform package
  `@temrax/keeper-win32-x64`; every runtime file and the script are checked against their pinned
  SHA-256 before every call, and nothing is compiled on the user's host.
