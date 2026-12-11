# Recorded examples

One recorded example per telemetry source. Each is built by hand, and every value in it is
invented: commits, digests and pseudonyms repeat one digit or letter, names start with `example`, and
paths name an invented `/work/example-project`. None is derived from a recorded session.

| File                              | Source adapter      | Format version       | Origin                                                                                                                                                                                                           |
| --------------------------------- | ------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `router-result-v1.json`           | `router-result`     | `1`                  | written from the result schema version 1 of `@temrax/schema`; it passes `parseResult`; its Codex CLI attempt records the amount paid 0, as routers wrote it for a subscription before that amount became unknown |
| `verify-result-recorded.json`     | `verify-result`     | `recorded-1`         | written from the field list of the recorded verify-result format in the package README, 9 keys                                                                                                                   |
| `verify-result-v1.json`           | `verify-result`     | `1`                  | written from the verify result schema version 1 of `@temrax/schema`; it passes `parseVerifyResult`                                                                                                               |
| `claude-transcript-2.1.334.jsonl` | `claude-transcript` | `2.1.334`            | written by hand in the line format of a Claude Code session transcript of that client version: a prompt, one model call written twice (two content blocks), a tool result, a second model call, a system note    |
| `codex-rollout-0.171.0.jsonl`     | `codex-rollout`     | `0.171.0-alpha.13.2` | written by hand in the line format of a Codex rollout of that client version: session start, one turn with a prompt, cumulative token counts (one repeated), a per-response record and an answer                 |
| `claude-hook-v1.json`             | `claude-hook`       | `1`                  | the Temrax hook record that `projectClaudeHookInput` writes, for a `Stop` event                                                                                                                                  |

The tests derive every invalid and unknown-version twin from these files at run time.
