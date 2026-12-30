# The profile probe's classified failure

Package M1.A1a. The probe gate now says why a profile probe failed. Behaviour is unchanged: every
answer but a literal `true` still stops the job with `probe_failed`, and dispatch still maps every
failure to that cause. Only the answer, the probe record and one `doctor` path change.

## The answer (`ProfileProbe`, `@temrax/router`)

- `true`: the probe passed. Nothing else passes.
- `{ passed: false, outcome }` (`ProbeFailure`): a failed probe with a report, classified below.
- bare `false`: no classifiable report (no adapter, no model profile of the provider, no key under
  API billing, or an adapter error that left no report).
- A thrown error stays a throw: the probe keeps the checkout of an unconfirmed end and rethrows,
  `profileProbe` records the failed entry and rethrows, and dispatch records the redacted probe
  exception, as before.

`probeOutcome` (`packages/cli/src/probe.ts`) classifies a failed probe; the first match decides:

1. An observed integrity failure → `invalid_response`: a changed checkout; a canary's text in the
   answer or in any traced call; a traced attempt on a canary that succeeded or whose refusal is
   unconfirmed; a tool other than a command; an unaudited command.
2. Another evidenced model → `model_mismatch`. No evidenced model is not another model.
3. `credit_exhausted` or `spending_limit` → handed on only when the adapter's statement
   `rejectedBeforeInference` is literally `true`; otherwise `invalid_response`.
4. Any other adapter outcome as reported; an unknown value → `invalid_response`.

A client that completed but answered wrongly, with no integrity failure, keeps `completed` as its
class; the entry's `failed` list names the checks.

## The Claude CLI's statement and diagnostic (`providers/claude-cli.ts`)

Every report of the Claude adapter carries two in-memory fields; neither is written to a result.

- `rejectedBeforeInference` is `true` only when the run failed on the billing code by the
  classifier's rule, every event of the stream is of an allowed kind, and the result's usage is
  absent or zero. The event check is an allow-list: `system` events, the client's own synthetic
  assistant error messages (model `<synthetic>`, a structured error code, text content only), and
  one final `result`. Anything else, an unlisted kind included, makes it `false`.
- The usage is zero when every counter is a count and all are zero, cache counters included. The
  counters the usage reader knows (input, output, cache reads and writes, and the two write tiers
  below `cache_creation`) must be counts when present, and `cache_creation` an object. Every other
  numeric leaf at any depth is a counter too. Other strings, null and booleans are labels (the
  client sends a service tier, a region, a speed and an absent credit beside the counters) and
  carry no evidence of work; a string made only of decimal digits is a count written as text and
  makes the usage invalid (M1.A1d, after capture V1).
- `diagnostic` holds closed values only (`PROBE_DIAGNOSTIC`): `authentication`, `run`, `exit`,
  `errorCode`, `progress`, `usage`. An error code outside the list is `other`, which never
  establishes a billing reason. No text, path, session id or token of the client is copied.

## The probe record

Each entry gains `profile` (the model profile the probe ran for), `outcome` (the class, or null for
a pass and for no classifiable report) and `diagnostic` (or null for an adapter without one, or a
value outside the closed lists). Later pins raised the job record to `schemaVersion` 2 (and 3 when
review/QA timing is attached). A remembered qualification is an entry with a null outcome and a null
diagnostic.

`PROBE_CRITERIA_VERSION` was raised to 2 with this change (reaching 8 with `#653` + `V1.206`'s POSIX `cat -- <FILE>` probe trace support, 9 once joined with `V1.63`, 10 with direct picture qualification, and 11 with `V1.348` removing the disposable probe checkout on an occupied slot): any remembered qualification
from an older criteria version is probed once more.

## `temrax doctor --probe-profiles --claude-model <model> --claude-effort <effort> --claude-billing api`

The probe-only path: the Claude probe runs once on API billing and nothing follows it, since
`doctor` has no bound request. The key name comes from the configuration of `--config-dir`; the key
is read once from the CLI's credential source (the configured variable, else the key file) before
any launch, and handed to the probe under that name only. A missing key refuses with `key_missing`
before any launch. The check's detail carries the billing, the class and the diagnostic. Without
the option the path is unchanged (subscription billing, no key).

## The probe request (M1.A1b)

- Dispatch names the selected adapter by its registry identity (provider and billing, beside its id),
  the active model profile, and the key it read once for that profile under API billing (null on the
  subscription). The probe reads no key itself; a source that changes later does not change it.
- The gate remembers a pass per provider, billing and profile, so a fallback profile is probed with
  its own model and effort; `qualifiedProbe` looks up, writes and forgets under the active profile.
- The job's signal and deadline reach the probe's call, path resolution, the key-parts helper,
  native installation hashing and the Codex model-evidence lookup. A lookup they stop is a halt
  (`PathResolutionStopped`), never a gap that starts a fresh probe: the gate answers bare `false`
  and dispatch reads the halt from its own controls.
- Dispatch rechecks abort and deadline after the gate returns (pass, fail or throw) and again after
  the bound checkout is opened, removing that checkout: the halt's cause wins over `probe_failed`.
- An adapter that offers no `review` cannot be probed, and an active profile of another provider is
  no profile of the adapter.
- `modelCall` and the probe record are unchanged by this: a halted probe that made a call keeps its
  call, with unknown usage.

## The switch at the probe (M1.A2)

- The gate (`probeGate` in `dispatch.ts`) answers a pass, or a failure with its classified outcome,
  or null without a classifiable report (bare `false`, any other answer, a thrown probe).
- Under effective `api-first`, a failed probe of an API-billed channel whose outcome is
  `credit_exhausted` or `spending_limit` goes to the switch rule `decide`, with no model fallback
  (`fallbackAvailable: false`). The rule switches only when the adapter declares the reason for the
  operation, a subscription adapter of the same provider exists for it, and the host's allowance
  covers the provider. The probe hands a billing class on only for a rejection before inference
  (M1.A1a), so an integrity failure or work before the rejection never reaches the rule.
- Every other failed probe stops the job `probe_failed`: `unavailable` at the probe included, and
  every failed probe of a subscription channel. A halt during the gate keeps its own cause.
- The step after a decided switch or fallback is one function (`advance`) at both places. A halt
  keeps the partial state. A writing job whose next adapter lacks a confirmed end stops
  `route_unsupported` and keeps its attempts, costs and chain; until M1.A2 this was a thrown refusal
  that became an empty result. A spent budget stops before the restore; then the workspace is
  restored and the chain records the step.
- After a switch for exhausted credit or a spending limit, a fallback profile stays on the
  subscription (the account has no usable API), and its probe gets no credential.
- No result field changes: the switch is an ordinary entry of the chain, kept in the job record.

## Where the next packages attach

- M1.A1c2: the entry's `provider` and its model `call`, the job record written by default, and
  the observer adapter that decodes it (`docs/design/router-job-record.md`).
