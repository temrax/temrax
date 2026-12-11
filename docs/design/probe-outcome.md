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
- `diagnostic` holds closed values only (`PROBE_DIAGNOSTIC`): `authentication`, `run`, `exit`,
  `errorCode`, `progress`, `usage`. An error code outside the list is `other`, which never
  establishes a billing reason. No text, path, session id or token of the client is copied.

## The probe record

Each entry gains `profile` (the model profile the probe ran for), `outcome` (the class, or null for
a pass and for no classifiable report) and `diagnostic` (or null for an adapter without one, or a
value outside the closed lists). `schemaVersion` stays 1. A remembered qualification is an entry
with a null outcome and a null diagnostic.

The probe source changed, so `PROBE_CRITERIA_VERSION` is 2: a remembered qualification of version 1
is probed once more after the next pin.

## `temrax doctor --probe-profiles --claude-billing api`

The probe-only path: the Claude probe runs once on API billing and nothing follows it, since
`doctor` has no bound request. The key name comes from the configuration of `--config-dir`; the key
is read once from the CLI's credential source (the configured variable, else the key file) before
any launch, and handed to the probe under that name only. A missing key refuses with `key_missing`
before any launch. The check's detail carries the billing, the class and the diagnostic. Without
the option the path is unchanged (subscription billing, no key).

## Where the next packages attach

- M1.A1b: the probe request (adapter by provider and billing, profile, the credential dispatch
  holds, the job's signal and deadline), the gate's memory key per profile in `dispatch.ts` and
  `qualifiedProbe`, and the control checks after the gate. `probeAdapter` still reads its key
  through `ProbeInput.credentials` until then.
- M1.A1c: the entry's `provider`, `usage` and cost, the job record written by default, and the
  observer adapter that decodes it. The entry fields added here are what it reads for each probe.
