# Recorded examples

The examples use invented data except for the three public records of pull request 212.
None is derived from a recorded client session.

The `-212.json` examples cover the public [queue run](https://github.com/temrax/temrax/actions/runs/48809174327)
and the first-parent landing of [pull request 212](https://github.com/temrax/temrax/pull/212).
`queue-run-212.json` is the unnumbered `queue-run-1` wrapper. `decision-212.json` is the
decision v1 from that artifact. Its canonical bytes match the local decision at digest
`55e5590daa2fdbf0fec67d3440b13c5575d11815a2b024bd41bc1cd755f81572`, so the same fixture
serves both adapters. `merge-212.json` holds the `git-1` landing facts.

`verdict-v1.json` and `role-result-v1.json` use toy assignments and profiles.
`verdict-v4.json` is the same verdict in the form that `temrax review run` writes, with a content key
and the tool's revision. The event schema knows one format of a verdict, so its event names `1`.
`green-record-v1.json` names the SHA-256 digest of the compact JSON of
`step-record-v1.json`. The tests supply matching run and plan bindings on a verify result.

| File                               | Source adapter      | Format version       | Origin                                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `router-result-v1.json`            | `router-result`     | `1`                  | written from the result schema version 1 of `@temrax/schema`; it passes `parseResult`; its Codex CLI attempt records the amount paid 0, as routers wrote it for a subscription before that amount became unknown                                          |
| `verify-result-recorded.json`      | `verify-result`     | `recorded-1`         | written from the field list of the recorded verify-result format in the package README, 9 keys                                                                                                                                                            |
| `verify-result-v1.json`            | `verify-result`     | `1`                  | written from the verify result schema version 1 of `@temrax/schema`; it passes `parseVerifyResult`                                                                                                                                                        |
| `claude-transcript-2.1.334.jsonl`  | `claude-transcript` | `2.1.334`            | written by hand in the line format of a Claude Code session transcript of that client version: a prompt, one model call written twice (two content blocks), a tool result, a second model call, a system note                                             |
| `codex-rollout-0.171.0.jsonl`      | `codex-rollout`     | `0.171.0-alpha.13.2` | written by hand in the line format of a Codex rollout of that client version: session start, one turn with a prompt, cumulative token counts (one repeated), a per-response record and an answer                                                          |
| `claude-hook-v1.json`              | `claude-hook`       | `1`                  | the Temrax hook record that `projectClaudeHookInput` writes, for a `Stop` event                                                                                                                                                                           |
| `router-job-record-v2.json`        | `router-job-record` | `2`                  | written by the job record writer of `packages/cli` (`jobRecord`) from invented probes: an API call with its usage and both amounts, a remembered qualification without a call, a failed subscription call without usage; it passes `parseRouterJobRecord` |
| `router-job-record-v1-pin-11.json` | `router-job-record` | `1` (unknown)        | written by the probe record writer of `pin-11` (`jobProbeRecordText`) from one invented probe: the form written before the record had a schema, which the adapter reads as an unknown version                                                             |

`router-work-result-v2.json` is the hand-built example for `router-work-result`, format
`2`. It follows the work result schema and uses the synthetic rollout's conversation
and token totals. The tests set the job marker times independently.

The tests derive every invalid and unknown-version twin from these files at run time.
