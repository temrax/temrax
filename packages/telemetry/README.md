# @temrax/telemetry

Local telemetry readers for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/telemetry` reads Temrax result files (`router`, `verify`, `queue-run`) and local coding-agent session logs (Claude Code, Codex, Antigravity) into normalized observer events for `temrax observe` and `temrax ui`.

- Reads Temrax's own files strictly by version and client logs by structure, reporting unreadable or unrecognized lines as explicit observation gaps instead of zero.
- Keeps prompts, answers, file paths and raw session identifiers out of emitted events, replacing session IDs with one-way SHA-256 pseudonyms.
- Exports `readTelemetryRecord`, `readRecordFile` and the source adapters (`routerResultSource`, `verifyResultSource`, `claudeTranscriptSource`, `codexRolloutSource`, and related readers).

How it works inside: [`docs/packages/telemetry.md`](https://github.com/temrax/temrax/blob/main/docs/packages/telemetry.md).

Documentation: [Observation contracts](https://github.com/temrax/temrax/blob/main/docs/design/observation-contracts.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
