# Router providers, billing and fallback

`@temrax/router` decides how one operation reaches a model: which provider adapter runs it, under
which billing, what follows an attempt that did not complete, and where the key comes from. It
depends only on `@temrax/schema`, `@temrax/core` and `@temrax/pricing`, starts no process and opens no
socket of its own: the CLI adapters run their commands through an injected launcher, and the API adapter
through an injected transport. The review view and the launchers are not part of this package yet; the job takes the hashes of
the bound view as its input.

## Providers

| Adapter             | Provider    | Billing                                    | Operations       | Usage format            |
| ------------------- | ----------- | ------------------------------------------ | ---------------- | ----------------------- |
| `openai-agents-api` | `openai`    | `api`                                      | `review`, `role` | `openai-agents-session` |
| `codex-cli`         | `openai`    | `subscription`                             | `review`         | `codex-exec-json`       |
| `claude-cli`        | `anthropic` | `api` or `subscription` (one adapter each) | `review`, `qa`   | `claude-stream-json`    |

An adapter registers its provider, billing, operations, usage format and, for API billing, the
outcomes per operation after which the job may switch to the same provider's subscription
(`ProviderRegistry`). A new provider is a new adapter; the router does not change.

- `openai-agents-api` opens one Agents API session without environment and with exactly the read
  functions it is given, answers every function call once, cancels a turn that did not end and
  deletes the session. It checks the session's model, effort and tools before the first function
  call. The base URL must be https without credentials.
- `codex-cli` runs the Codex CLI directly (no shell, no WSL) on the subscription: `login status`
  must show the ChatGPT login before anything runs, and the model that answered comes from the
  session record the launcher reads (`modelEvidence`).
- `claude-cli` runs the Claude CLI in restricted mode with only the given tools and deny rules.
  `auth status` must show exactly the required billing before any inference: the API key from the
  configuration, or the subscription login without any key.

Each CLI child gets the launcher's base environment without account, key and endpoint variables
(`ANTHROPIC_*` keys and endpoints, `OPENAI_*`, `CODEX_API_KEY`, every `TEMRAX_*` name) and without
a calling Claude Code session's own variables. A child under API billing gets its one key, as
`ANTHROPIC_API_KEY`.

## Billing and fallback

`dispatch(request, context)` runs one operation over a primary profile and at most one fallback
profile of the same provider.

1. **Billing rule.** A model of the caller's own provider runs `subscription-only`; a model of
   another provider takes the configured route (`api-first` by default; `billingRoute`).
2. **Before any call** the job is refused (`RouterRefusal`) when a fallback profile crosses the
   provider, the price catalog names another provider for a model, the provider has no adapter for
   the operation on the route, a writing job has no workspace guard, or, on `api-first`, the key of
   any profile is missing. A missing key names the key, never a value, and never switches to the
   subscription. `subscription-only` never reads a key and never runs an API adapter.
3. **After each attempt** (`decide`): `completed` finishes; on `api-first` an API attempt switches
   to the same model on the subscription only for a declared switch reason (OpenAI review:
   exhausted credit, spending limit, unavailability; Anthropic review and QA: exhausted credit,
   unavailability; role: none); an `unavailable` attempt falls back to the next profile, starting
   again with the route's first billing, or on the subscription once the job switched for exhausted
   credit or a spending limit (both hold for the whole account); every other outcome stops: authentication, rate limits,
   content rejection, model refusal, model mismatch, limits, interruptions and invalid answers.
4. **Writing jobs** save before the first attempt and restore before every switch and fallback; a
   failed restore stops. After a stop nothing is restored, so the partial state stays.

Every attempt records its profile, adapter, billing, model, outcome, the model the provider
evidenced, usage in the neutral form of `@temrax/pricing` and the catalog cost (`attemptCost`).
A completed answer from another model than the requested one is `model_mismatch`.

## Keys

Key **names** come from the configuration (`models[].credentialName`, else the provider's
`credentials.names` entry), always in the `TEMRAX_` form. Values come from a `CredentialSource`:
`environmentCredentials(env)` reads exactly the named variable; `keyFileCredentials(files, names)`
reads the first existing file of the list, in dotenv form, only when a key is needed, and refuses a
file that holds any other name. A value is held as a `Secret`, which serializes, prints and
inspects as `[REDACTED]`; details and answer texts are redacted of every key value used.

## Outcomes

`completed`, `unavailable`, `credit_exhausted`, `spending_limit`, `model_refused`,
`limit_exceeded`, `interrupted` and `invalid_response` are the attempt outcomes of the result
schema. `authentication_failed`, `rate_limited`, `content_rejected` and `model_mismatch` end an
attempt for a reason that is never unavailability.

## Supervised CLI launchers

Create `nativeLauncher({ slot, codexHome })` and pass its `launch` and `modelEvidence`
together to `codexCliProvider`. The native launcher runs on Windows and Linux.
`claudeCliProvider` takes the same native `launch`; its billing remains independent.
A plain callback is refused by CLI providers: only a supervisor-issued execution
handle can start a CLI. Tests use an internal fixture issuer that is not exported.

The slot is persistent state, not a fresh directory per attempt. All native writing
adapters for one workplace must use the same slot, including subscription and API
billing. On Windows its directory must have the private owner ACL required by the
supervisor. A rejected replacement leaves the original job running. A failed end
proof produces `end_unconfirmed`; there is no restore, billing switch or fallback.

`wslLauncher({ executable, distribution, node, bridge, slot, codexHome })` uses the
Windows WSL executable and an explicit Linux Node executable and installed supervisor
bridge (`dist/src/wsl-bridge.js`). Its slot and Codex home are Linux absolute paths.
The distribution must already have Windows interop disabled. The launcher never
changes its settings. `wslPath(options, windowsPath)` uses the supervised system
converter and verifies the reverse conversion before returning a Linux path. Resolve
cwd and permission paths before building provider arguments. WSL serves the read-only
Codex provider; Claude and writing jobs use native execution in this package.

Both launchers set `CODEX_HOME` and read session evidence from its `sessions` tree.
Missing, ambiguous, malformed or conflicting records fail model evidence. There is
no fallback to the host's default home. The profile probe and data release still gate
CLI inference through dispatch; launcher construction does not qualify a profile.

Provider `execution` declares read/write access, work location, session kind and
confirmed end. QA admission requires both write and confirmed end before invoking
an adapter; billing switches and fallbacks recheck the next adapter before restore.
Unknown declarations cannot authorize a writing job.

Native tests run in the regular suite, including Linux CI. The optional WSL host proof
uses `TEMRAX_TEST_WSL`, a JSON object matching `WslOptions`; its `slot` is a disposable
parent for test-owned subdirectories. It exercises grandchild/orphan cancellation,
blocked replacement and its allowed twin, lossless paths, session home and actual
Windows-executable refusal in a dedicated interop-disabled WSL2 distribution.

## Jobs and `result.json`

`runJob(request, context)` runs one job and returns a schema-valid `result.json` value of
`@temrax/schema` (version 1), the redacted answer text as evidence for the caller, and for `qa`
what happened to the workspace. The request carries the job id, operation, route, profiles,
prompt, image count, limits and the **binding** of the view the caller built: base, candidate and
the hashes of diff, view and request. Every attempt records that view and request hash, its model,
effort, channel, outcome, usage, the price catalog and both amounts (API equivalent and amount
paid). The result records the route the job asked for; each attempt's channel shows the billing it
ran on. `writeResultFile(file, result)` writes a new file only; every result the router builds is
read back through the schema reader first, so an invalid document never leaves the router.

A job ends in exactly one of two technical states:

- `finished`: the last attempt completed with a usable answer. A review carries its canonical
  verdict line and finding counts; QA and role carry the report state (`finished`,
  `owner_needed`, `blocked`). A finished job whose report state is `blocked` stays distinguishable
  from a technically blocked job.
- `blocked` with a `cause`: a refusal before any call (the `RouterRefusal` code, an exceeded
  limit, a refused QA target) with no attempt, or the reason the attempts ended. A blocked result
  never ends in a completed attempt: a completed answer without a usable verdict or report state is
  recorded as `invalid_response`, and the cause says what was missing.

Attempt outcomes that the result schema lacks are stops, never switch reasons, so they are always
the last attempt; the cause keeps their name and the attempt the nearest schema outcome:

| Router outcome          | Attempt outcome    | Cause                   |
| ----------------------- | ------------------ | ----------------------- |
| `authentication_failed` | `invalid_response` | `authentication_failed` |
| `rate_limited`          | `limit_exceeded`   | `rate_limited`          |
| `content_rejected`      | `model_refused`    | `content_rejected`      |
| `model_mismatch`        | `invalid_response` | `model_mismatch`        |

A stop between attempts names its reason: `aborted`, `time_limit_exceeded`, `budget_exceeded` or
`restore_failed`.

## Verdict, findings and report state

- **Verdict.** Only a canonical line `VERDICT: APPROVE` or `VERDICT: REQUEST_CHANGES` with nothing
  else on it (emphasis around the tokens, a heading mark and a closing period allowed) becomes the
  verdict line. Every other verdict statement is a prose signal, collected generously: the tokens
  `APPROVE` and `REQUEST_CHANGES` anywhere in a line; a label such as `Verdict:`, `Decision:` or
  `Recommendation:` with a known value, at the line start or anywhere in the line (a verdict label
  followed by further text included); a line that is only `PASS`, `FAIL`, `APPROVED` and the like;
  or a sentence such as "I request changes", "we can't approve", "should not be merged" or
  "changes are required" (a negator earlier in the same clause, as in "no further changes are
  required", turns such a phrase off). Inline code, fenced code blocks and the contract's
  `FINDING:` lines carry no signal. A prose-only verdict is recorded as the cause
  `verdict_prose_approve` or `verdict_prose_request_changes` and never read as an approval. Two
  different canonical verdicts, a canonical verdict beside any different signal, or a canonical
  approval beside an in-scope blocker or major in the field form give `verdict_contradictory`;
  nothing gives `verdict_missing`. Prose recognition is a closed list of forms: a signal it misses
  cannot create an approval, it only fails to block one, and a signal it finds wrongly blocks.
- **Findings.** A finding is a line in the review contract's field form,
  `FINDING: <severity> | ...`, or a line that starts with its severity (`blocker`, `major`, `minor`,
  optionally in a list item, bold or brackets) followed by a location: a path with a line or line
  range, or an image file, bare, in backticks or as a Markdown link. Severity words without a
  location are not counted.
- **Report state.** The first line of a QA or role answer, alone, with an optional `State:` or
  `Status:` label. Otherwise `state_missing`.

## The `qa` writing job

A QA job names its target files, the restricted-writer policy and a new state directory. Every
target must pass the shared rule of `@temrax/core` (`checkRestrictedAccess`, links resolved: only
Markdown in the configured directories, never key files or Git metadata) before anything else
happens; a refused target blocks the job with the cause `write_refused_<reason>` and no attempt.
The file guard then

1. saves every target's initial bytes to `<state>/before` (with a manifest of paths and SHA-256)
   before the first attempt;
2. before each billing switch and model fallback checks every target again with the shared rule,
   changed or not, and restores each changed one: a target the job replaced by a link or moved out
   of the allowed directories is never written through or handed to the next attempt, and the job
   stops with `restore_failed`;
3. on a halt (the caller's stop, a time limit, a budget, an interrupted attempt or any other
   limit) leaves the partial state in place and copies it to `<state>/halt`;
4. after any other failed end restores the initial state, removing files the job created.

## Limits and budgets

`RouterLimits` has the shape of the settings `router.limits.*` (`jobTimeoutMs`, `promptBytes`,
`answerBytes`), `router.budgetUsd.*` (`job`) and `router.imageLimit`. Configuration version 1
carries `router.timeoutMs` and `router.maxBudgetUsd`; `routerLimits(config.router)` maps them and
takes the other limits from `ROUTER_LIMIT_DEFAULTS`. Each exceedance is a cause in the result:
`prompt_limit_exceeded` and `image_limit_exceeded` before any call; `time_limit_exceeded` when the
job's deadline passes, also for an answer that completed after it; `budget_exceeded` when the API
attempts have spent the job budget (no further API attempt starts, and the job halts before any
restore, so a writing job keeps its partial state; a zero budget allows none) or a finished
attempt went above it;
`answer_limit_exceeded` for an answer above `answerBytes`. A provider's own limit stays
`limit_exceeded`.

## Isolation

The router has no dependency on an observer. A test loads the package entry in a child process and
records every module Node's resolver reaches: all of them belong to the router, `schema`, `core` or
`pricing` or `supervisor`.
