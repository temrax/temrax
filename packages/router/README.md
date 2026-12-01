# Router providers, billing and fallback

`@temrax/router` decides how one operation reaches a model: which provider adapter runs it, under
which billing, what follows an attempt that did not complete, and where the key comes from. It
depends only on `@temrax/schema` and `@temrax/pricing`, starts no process and opens no socket of
its own: the CLI adapters run their commands through an injected launcher, and the API adapter
through an injected transport. The review view, the result file and the launchers are not part of
this package yet.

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
