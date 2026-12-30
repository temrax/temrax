# @temrax/observer

Local delivery telemetry, privacy filter and cost/timing reporting for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/observer` collects local observation events from Temrax results and coding-agent session logs into an append-only journal (`file` or `git-ref`) and computes per-delivery timing, review and cost reports for `temrax observe` and `temrax ui`. The observer itself sends no data over the network.

The CLI can show these reports in a live tab. Only `temrax ui` started by a person in a local terminal opens a temporary service on `127.0.0.1`. Close the tab or press Ctrl+C to stop it. Use `temrax ui --file` for a snapshot without a listener or set `TEMRAX_UI=file` for future calls.

## What it does

- **Inbox and privacy filter (`createInbox`, `filterEvent`):** validates every event against `@temrax/schema/observer-event`, replaces raw session IDs and UUIDs with one-way SHA-256 pseudonyms, strips secrets and file paths from optional notes, and excludes prompts, answers and transcripts.
- **Append-only journal (`readJournal`, `openDestination`, `collect`):** stores events per stream (`operational` or `evaluation`) with chained SHA-256 hashes and compare-and-swap appends, never modifying branches, `HEAD`, the index or the working tree.
- **Analysis and reporting (`buildReport`, `renderReport`, `writeReport`, `measurementLine`):** computes delivery outcomes, review rounds, elapsed working and waiting time, token cost valuations via `@temrax/pricing`, before/after process comparisons and explicit observation gaps when data is missing.

## Recording marks and declared sizes

With the observation repository and root configured, the CLI writes manual events through this package:

```sh
temrax observe emit --kind size --delivery TOY.1 --size M
temrax observe emit --kind mark --name trial-start --at 2030-01-02T08:00:00Z
temrax observe
```

Use `temrax observe --report-version 3` (or `--report-version 2`) when an older consumer expects an earlier report schema version.

How it works inside: [`docs/packages/observer.md`](https://github.com/temrax/temrax/blob/main/docs/packages/observer.md).

Documentation: [Observation contracts](https://github.com/temrax/temrax/blob/main/docs/design/observation-contracts.md) · [Process comparisons](https://github.com/temrax/temrax/blob/main/docs/design/process-comparisons.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
