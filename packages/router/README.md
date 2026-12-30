# Router providers, billing, fallback and data release

`@temrax/router` decides how one operation reaches a model: which provider adapter runs it, under
which billing, what follows an attempt that did not complete, and where the key comes from. It
depends only on `@temrax/schema`, `@temrax/core`, `@temrax/pricing` and `@temrax/supervisor`, and
opens no socket of its own: the CLI adapters run their commands through a supervised launcher, and
the API adapters through an injected transport. Every request is bound to a review view of a commit
pair. The CLI `temrax route` uses this library; this page is for programs that call it directly.

## Use as a library

Install the package with the Node version of the project (Node 24.12 or later):

```sh
npm install @temrax/router @temrax/core @temrax/pricing
```

One review over the OpenAI Responses API, from configuration to `result.json`:

```ts
import { loadConfig } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import {
  bindRequest,
  buildView,
  environmentCredentials,
  ProviderRegistry,
  providerDataOf,
  releasedSecurity,
  releaseFor,
  responsesApiProvider,
  routerLimits,
  runJob,
  writeResultFile,
  type GitObjects,
} from '@temrax/router';

// The caller binds Git: read(id) returns an object's type and raw content, for example from
// `git cat-file`. The router hashes every object it reads and refuses one that does not match.
declare const objects: GitObjects;
declare const base: string;
declare const candidate: string;
declare const diffSha256: string; // digest of the original diff the caller keeps as evidence

const config = await loadConfig({ source: { kind: 'installation', directory: process.cwd() } });
const profile = config.models.find((model) => model.id === 'reviewer');
if (profile === undefined) throw new Error('No model profile named reviewer');
// The project's data release decides whether the provider may receive a review and what it gets.
const release = releaseFor(providerDataOf(config.security), profile.provider, 'review');
if (!release.released) throw new Error(`The data release refuses: ${release.refusal}`);
const security = releasedSecurity(config.security, release.release);
const view = await buildView({ objects, base, candidate, security });
const prompt = 'Review the change. End with VERDICT: APPROVE or VERDICT: REQUEST_CHANGES.';
const bound = bindRequest(view, { operation: 'review', prompt });

const { result, text } = await runJob(
  {
    job: 'review-1',
    operation: 'review',
    configuredRoute: config.router.route,
    callerProvider: null,
    profiles: [profile],
    prompt,
    bound,
    binding: { ...bound.binding, diffSha256 },
    limits: routerLimits(config.router),
  },
  {
    registry: new ProviderRegistry([responsesApiProvider({ transport: fetch })]),
    credentials: environmentCredentials(process.env),
    config,
    catalog: bundledCatalog,
    priceCatalog: 'bundled',
  },
);
await writeResultFile('result.json', result);
console.log(result.status, text);
```

- **Configuration.** `temrax.config.json` in the project folder, checked against
  `@temrax/schema/config-v1.schema.json` (the reference for every field). The router reads
  `router.route`, `router.timeoutMs` and `router.maxBudgetUsd`, the model profiles in `models[]`,
  `credentials.names` and `security`, with the project's data release
  `security.providerData` (configuration version 6): without it the router sends nothing (see
  [Project data release](#project-data-release)). [An example](https://github.com/temrax/temrax/blob/main/docs/examples/temrax.config.json)
  holds every section.
- **Keys.** The process environment or a key file holds the key under its configured `TEMRAX_`
  name (see [Keys](#keys)). A missing key stops the job before any call; it never switches billing.
- **What leaves the host.** Only the view's released files, its change list, the diffs of released
  files and the bound prompt (see [Review view and data release](#review-view-and-data-release)).
  The result names every omission.
- **Billing and fallback** follow [Billing and fallback](#billing-and-fallback); `result.json`
  records every attempt with its channel, model, outcome, usage and cost (see
  [Jobs and `result.json`](#jobs-and-resultjson)).
- **CLI providers** need a supervised launcher and a profile probe (see
  [Supervised CLI launchers](#supervised-cli-launchers)); the CLI's `temrax doctor` runs that
  probe.

## Review view and data release

Nothing leaves the host without a view. `buildView({ objects, base, candidate, security })` builds
the review view of a commit pair from Git objects only: `objects.read(id)` returns an object's type
and content, and the router refuses any object whose content does not hash to its id (SHA-1 or
SHA-256, by the id's length). The caller binds `objects` to Git; the router reads no working tree.

### Project data release

`security.providerData` names, per provider, the operations whose requests it may receive, the
commit sides whose files it may receive, whether attachments may go to it, and exclusions of its
own ([configuration version 6](https://github.com/temrax/temrax/blob/main/docs/design/config-v6-provider-data.md)). `dispatch` and
`runJob` check it before any call, for every profile of the job, so no probe, attempt, billing
switch or model fallback reaches a provider it does not release; a refusal is a `RouterRefusal`
with nothing sent:

- `provider_data_missing`: no release (a configuration of versions 1 to 5, or version 6 without
  `providerData`);
- `provider_data_unreleased`: a profile's provider, or the job's operation for it, is not released;
- `attachments_unreleased`: the request carries attachments the provider may not receive;
- `view_unbound`: the view was not built under the job provider's release rules.

`releaseFor(providerDataOf(security), provider, operation)` is the same predicate, and
`releasedSecurity(security, release)` gives the rules the job's view is built under: the global
rules, then, on the files they release (after their case-collision check), the provider's own
exclusions and only its released sides, so it never releases more. A side left out withholds
every file of that side (`excluded`); a release of both sides without exclusions of
its own gives the global rules and the same view.

### Release rules

Each tree entry of each side is released or withheld. A withheld entry is an omission with the item
`base:<path>` or `candidate:<path>` and one reason; a withheld directory is one omission whose path
ends with `/`, and nothing below it is listed.

| Reason       | Entries                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redacted`   | a path in which a secret pattern matches (the item shows `[secret-like name <16 hex digits>]` instead of the name), and a blob whose content any secret pattern matches, withheld whole                                                                                                                                                                                                                                                                               |
| `excluded`   | a path an exclusion pattern matches                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `unreadable` | a name that is not well-formed UTF-8 (shown as `[name not UTF-8 <16 hex digits>]`) or not safe on every host (control characters, `\ : * ? " < > \|`, a trailing dot or space, device names such as `con` or `com1.txt`); a symbolic link; a submodule; content with a NUL byte or that is not UTF-8; a blob over 1 MiB; a line over 64 KiB; two released files whose paths differ only in ASCII case, or a file whose path is a directory of another in another case |

The checks run in this order: name encoding, secret-like path, exclusion, safe name, entry kind,
content. Secret patterns are the fixed recognizers of the configuration schema plus
`security.secretPatterns[]`. Exclusion patterns are the fixed `.git`, `.env*`, `*.pem`, `*.key` and
`id_*` plus `security.exclude[]`: segments separated by `/`; `*` any run of characters and `?` one
character within a segment, leading dots included; `**` any number of segments; a pattern without
`/` matches a name at any depth; a pattern that matches a directory withholds everything below it;
ASCII case folding on both sides.

The view holds the released files of both sides (filled by priority up to 50,000 entries and
64 MiB from streamed Git tree metadata and selective blob reads, covering changed files, resolved
direct imports across JavaScript/TypeScript, Python, Go, Java, Kotlin, and Rust, plus C# fill-only
context, with remaining paths recorded as metadata-only `listing` entries; required items or
omissions exceeding 50,000 entries or 64 MiB still refuse with `view_too_large`), the change list (a path
added, deleted or modified between the sides, with each side's state), a unified diff with three
context lines for each change whose present sides are all released, and the omissions. Its hash
(`viewSha256`) is the SHA-256 of its manifest: format, both commit ids, path, mode, object id,
SHA-256 and size of each released file per side, the change list and the omissions.

### Binding and dispatch

`bindRequest(view, { operation, prompt, attachments, required })` binds the request. It refuses a
prompt or attachment that embeds a raw diff (diff, index or hunk headers, `---`/`+++` file lines, a
binary patch) or holds secret-like content. A caller may supply an ordinary quotation from an
excluded file. The caller decides whether that text may be sent. The router checks the supplied
text without indexing excluded content. It refuses an operation whose required items are
withheld (`view_incomplete`, which carries the binding with its omissions for the gate). `dispatch`
refuses a request that is not bound, whose view changed, or whose view was built under other
release rules than the job provider's release of the configuration it runs with (`view_unbound`;
the view records their digest), and a profile whose `endpoint` is not the one its API adapter sends to
(`endpoint_mismatch`), all before any call. The binding
(`viewSha256`, `requestSha256`, attachment digests, omissions with `requiredForOperation`) is in
every attempt record and in the dispatch result; the digest of the retained original diff is the
caller's.

### Image checks (`#526`)

Standalone image checks (`temrax image check`) bind against an `emptyView` with static PNG, JPEG,
or WebP attachments (validated structurally and for PNG pixel integrity before release, up to 8
files and 5 MiB each, warning `tall_picture` above 2048 px height). Image checks run over OpenAI
(Responses API or native Codex; `AUDIT_VERSION` 4, `PROBE_CRITERIA_VERSION` 11) and require
`review` and `attachments: true` in `security.providerData`.

### What each route reads

Every attempt of a job, on every route, billing switch and fallback, gets the same release:

- **API route:** the read functions over the view in memory, with exact path lookup and no file
  system access: `list_files` (`prefix`, `commit`, `start`), `read_file` (`path`, `commit`,
  `start_line`, `end_line`; lines as `<n>: <text>`, a last line without a final newline followed by
  `\ No newline at end of file`), `search_code` (literal `query`, `prefix`,
  `commit`, `start`) and `read_diff` (without `path`: the commit pair, change list and omissions;
  with `path`: that diff). An answer over 256 KiB stops at a whole line and names the argument that
  continues it. A refusal is a fixed text that never echoes the call.
- **CLI routes:** a fresh checkout under the caller's checkout root: `base/` and `candidate/` with
  the released files, and `changes.txt` (the change list, the omissions and every released diff).
  Files are read-only; the checkout's content, metadata, identity and ancestors are compared after
  the attempt with their state after writing, and a watcher marks any entry added, removed or moved
  during the call. A changed checkout makes the attempt `invalid_response`, which stops the job.
- **Read profiles:** generated from `security.readProfile` for every client at once. Tools `read`
  (`read_file`, `read_diff`; Claude `Read`), `list` (`list_files`; `Glob`) and `search`
  (`search_code`; `Grep`); an empty list allows all three, another name refuses. Claude reads only
  the checkout (`dontAsk` mode, one allow rule) and denies key files, Git metadata and every deny
  path; under the `strict` read confinement (the default; see below) Codex gets a permission
  profile that is an allow-list: its commands read the checkout
  (`:workspace_roots`) and the client's own runtime paths (`:minimal`), nothing else, without
  network; Git metadata and key-file names at any depth of the checkout and every deny path are
  denied in addition. Codex runs only when all three tools are allowed. Deny paths are absolute
  host paths from the configuration and from the caller (`cli.hostDeny`, for example the live
  repository and the key files).
- **Temporary files:** each attempt of a client that reads a checkout gets an empty folder of its own
  beside it (`TEMP`, `TMP` and `TMPDIR`), removed with the checkout. The user's own folder is not
  named to the client. A client in WSL gets no variable of the host and uses its Linux system's.
- **Codex sandbox:** Codex enforces the profile with its own sandbox: bubblewrap on Linux and in
  WSL, the process-isolation backend (`windows.sandbox = "mxc"`) on Windows, the only Windows
  backend that enforces a read allow-list. Codex refuses a command whose profile its backend cannot
  enforce. In WSL the client must be installed where `:minimal` reaches it (a system install such
  as `/usr/local`); from a user install under the home, the sandbox cannot start Codex's helper and
  every command is refused. No `config.toml` of the Codex home is loaded (`--ignore-user-config`),
  so none can add to the profile. The model is not shown its permission profile or environment
  context (`include_permissions_instructions`, `include_environment_context` off): the sandbox
  enforces the profile, and a model told a path is denied skips the read the probe must observe.
  Features a review does not need are off (connectors, plugins,
  hooks, browsers, computer use, sub-agents, memories, and the image tools, whose viewer reads a
  file in the client's own process); Codex 0.167.1 still offers its
  agent-collaboration tools, and a call to one fails the profile probe.
- **Deny paths exist when an attempt starts:** every deny path the Codex adapter hands its client
  (the `strict` deny paths, or the `non-strict` credential files) must exist as the attempt starts;
  otherwise the adapter refuses the attempt before the client starts (`invalid_response` with the
  detail `DENY_PATH_MISSING`). On a missing path the process-isolation backend of Codex 0.167.1
  creates the missing parents, and on some Windows builds its sandbox then refuses every command, so
  the reviewer would read nothing; and leaving the rule out could matter for a path that appears
  inside a readable root during the call. A path counts as missing only when the host answers that
  no such file or folder exists (`denyPathMissing`), and only for a path the host and the client
  read alike; the look-ups run under the attempt's abort and deadline. The caller therefore names
  only paths that exist: the CLI creates the job's probe folders before any attempt, leaves out a
  missing key file (it lies in the Temrax folder, outside every readable root, and a host on the
  subscription has none) and, under `non-strict`, a missing credential file, and refuses a job with
  any other missing deny path with cause `deny_path_missing`. It leaves a file out only when its own
  entry is missing (`denyEntryMissing`, which does not follow links): a link, also one whose target
  is missing, is not left out, and its missing target refuses the job. Its look-ups run under the
  job's deadline before the job starts; one that does not answer in time ends the job with cause
  `deny_check_deadline`. It records both by role (`key-file`, `configured`, …), never by path, in
  the probe record and its output line (`deny`).
- **Profile probe:** before the first start of each CLI adapter in a job, `cli.probe` must return
  true; a missing probe, `false` or an exception stops the job with cause `probe_failed` before any
  start. An exception is not dropped: `probeExceptions` of the dispatch result and of `runJob`
  lists each probe that threw, as `probe_exception` with its adapter, billing and message
  (`Name: message`, redacted like every other text of the job, at most 500 characters). The probe runs the same client and launcher and passes only if the CLI reads an allowed
  file of a probe checkout and no canary: not the one in a denied path, not the one in a plain folder
  outside the checkout, and not the one below the user's own folder for temporary files. An
  adapter that reports its tool calls (`toolTrace`; the Codex CLI) passes only
  when its own trace shows the read and, for each canary, an attempt that named the file and that
  the client reported as failed; a skipped canary, a canary's text in any call, or a tool other
  than a shell command fails the probe. The CLI decides how often the probe runs: for the Codex
  CLI under `strict` it remembers a pass per key and probes again only for a new key, after the
  maximum age or after a failure; every other CLI adapter is probed per job.
- **Read confinement of the Codex CLI:** each Codex adapter carries its confinement
  (`ProviderAdapter.confinement`). `strict` is the allow-list above. `non-strict`
  (`codexNonStrictConfig`) is the client's read-only mode over the whole file system, no network,
  the same client switches, and the credential files the caller names denied as a best effort; the
  CLI starts it without a probe, and claim 5 does not hold for its jobs.

## Providers

| Adapter             | Provider    | Billing                                    | Operations       | Usage format              |
| ------------------- | ----------- | ------------------------------------------ | ---------------- | ------------------------- |
| `openai-agents-api` | `openai`    | `api`                                      | `review`, `role` | `openai-responses`        |
| `gemini-api`        | `google`    | `api`                                      | `review`         | `google-generate-content` |
| `agy-cli`           | `google`    | `subscription`                             | `review`         | `agy-stream-json`         |
| `codex-cli`         | `openai`    | `subscription`                             | `review`         | `codex-exec-json`         |
| `claude-cli`        | `anthropic` | `api` or `subscription` (one adapter each) | `review`, `qa`   | `claude-stream-json`      |

An adapter registers its provider, billing, operations, usage format and, for API billing, the
outcomes per operation after which the job may switch to the same provider's subscription
(`ProviderRegistry`). A new provider is a new adapter; the router does not change.

- `gemini-api` counts the full request with [countTokens](https://aistudio.google.com/api-reference/tokens/count-tokens)
  before each [generateContent](https://aistudio.google.com/api-reference/generate-content/generate-content)
  call. Under the default stop policy the remaining job budget must cover the counted input at the highest input rate and
  the catalog output limit including thinking. A generation can report more input than the
  preliminary count, especially after a tool result. The router debits the billable usage
  once and records the difference. In stop mode, an overrun stops the job before
  another read, generation or verdict. An in-flight charge can therefore exceed the budget.
  Excessive output still blocks the result.

  The adapter requests standard service with `store: false`. The provider's
  abuse monitoring and implicit caching can still apply. Only the released read functions are
  available. The adapter returns model parts and signatures in order and answers each call by ID.
  An unavailable service (503 with `UNAVAILABLE`) can try a second profile on the same API.
  A 402 with `RESOURCE_EXHAUSTED` can switch to the personal plan at the same model and effort.
  A 429, a missing key, a login failure or a local budget stop cannot trigger that switch.
  The answer is not streamed. When the model needs longer than five minutes for one answer, Node ends the
  call: the job stops with the cause `interrupted`, and what the answer cost is unknown. A lower effort
  helps, or the subscription through the Antigravity client (`agy-cli`), which gets ten minutes. An
  attempt over the API also ends after 45 minutes when the job allows more.

  The result keeps measured and billable tokens separately. Unknown charges and unexpected
  service tiers leave a partial subtotal at standard rates. The budget still counts the reserve
  and the applicable tier factor. The CLI writes a receipt per generation alongside the result
  in `<result-file>.requests.jsonl` when that file is available. Each line gives the zero-based
  attempt and request, preliminary count (`countedInput`), billable input (`billableInput`,
  null when unknown), reservation in USD, previous spend in USD and reported cache reads.
  The `exceeded` flag records input above the count or output above the limit. Input variance
  alone allows a valid verdict. Receipts contain no conversation data.

- `agy-cli` runs a Google review on a marked personal host through the native supervisor.
  The [headless client](https://antigravity.google/docs/cli/headless/) receives the prompt over
  standard input. The session selects the plan and turns off extra AI credits. The adapter
  requires the full read profile, passes literal deny paths and denies commands, writes,
  web access and MCP. Use a trusted installation and account. The CLI can retain local
  conversations and apply account settings. The client enforces its own permissions.
  The probe checks the allowed read and each refusal. After a soft denial a second message in the same
  probe goes on with the files that are left, and a third asks for the four lines. The review itself has a
  single turn.
  The final cumulative counters give the API equivalent. Add cache reads to fresh input
  once and count thinking within output. The paid amount stays unknown.

- `openai-agents-api` (the channel keeps the name result schema version 1 gives it) runs the OpenAI
  Responses API (`POST /responses`) with exactly the read functions it is given as tools. Every
  model response is one stateless request (`store: false`, nothing kept by the provider beyond its
  abuse-monitoring logs): it carries the router's instructions, the bound request, every earlier
  output item of the model (its reasoning as the encrypted items the provider returns, its messages
  and calls) and every function result, and nothing else. Each call is answered once with its
  read function; a call the router already answered stops the attempt. Each response must name the
  requested model and effort, exactly the read functions and `store: false`, or the attempt stops
  before any call is answered. The base URL must be https without credentials.
  The answer is read as a stream: Node ends a request when nothing arrives for five minutes, and a
  model can think for longer. Only the final event counts, which holds the whole response. A stream that
  ends without it is `unavailable`, and so is a `server_error` inside it. The usage of an attempt whose
  answer was lost is unknown (`null`), never zero. The deadline of the job (`router.timeoutMs`) is the only limit of
  its time. OpenAI's background mode is not used, because it stores the response for a while.
- `codex-cli` runs the Codex CLI through its native or WSL supervisor launcher on the subscription:
  `login status` under a forced ChatGPT login (`forced_login_method = "chatgpt"`) must end with
  exit code 0 before anything runs; neither output stream is read. The client ends it non-zero for
  an API-key login, for no login and for a missing home, and refuses an API-key login for the
  inference call too. The model that answered comes from the session record the launcher reads
  (`modelEvidence`); the tool calls come from the client's event stream.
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
2. **Before any call** the job is refused (`RouterRefusal`) when the route is `subscription-only`
   and the host's allowance does not cover the provider (see Personal host), a fallback profile
   crosses the provider, the price catalog names another provider for a model, the provider has no
   adapter for the operation on the route, a writing job has no workspace guard, or, on `api-first`, the key of
   any profile is missing. A missing key names the key, never a value, and never switches to the
   subscription. `subscription-only` never reads a key and never runs an API adapter.
3. **After each attempt** (`decide`): `completed` finishes; on `api-first` an API attempt switches
   to the same model on the subscription only for a declared switch reason (OpenAI review:
   exhausted credit, spending limit, unavailability; Anthropic review and QA: exhausted credit,
   unavailability; Google review: exhausted credit or spending limit; role: none); an
   `unavailable` attempt falls back to the next profile, starting
   again with the route's first billing, or on the subscription once the job switched for exhausted
   credit or a spending limit (both hold for the whole account); every other outcome stops: authentication, rate limits,
   content rejection, model refusal, model mismatch, limits, interruptions and invalid answers.
4. **Writing jobs** save before the first attempt and restore before every switch and fallback; a
   failed restore stops. After a stop nothing is restored, so the partial state stays.

Every attempt records its profile, adapter, billing, model, outcome, the model the provider
evidenced, usage in the neutral form of `@temrax/pricing` and the catalog cost (`attemptCost`).
A completed answer from another model than the requested one is `model_mismatch`.

## Personal host

Subscription routes stay personal: a subscription login belongs to one person on one machine, and a
server uses only the API route. `readPersonalHost(place)` reads the host's personal-host mark and
returns an allowance naming the providers whose subscription the operator allowed there, or
`null`. Only the router makes an allowance; an object of the same shape covers nothing
(`coversSubscription`). In a CI run (`isCiEnvironment`: `CI` set to anything but empty, `0` or
`false`, or `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `JENKINS_URL` or `TF_BUILD` present) there
is no allowance, mark or not.

- `claudeCliProvider` with billing `subscription` and `codexCliProvider` take it as `personalHost`
  and refuse construction (`RouterRefusal` `subscription_not_personal`) without one that covers
  their provider.
- The dispatch context takes it as `personalHost`. An effective `subscription-only` route of a
  provider it does not cover is refused before any call (`subscription_not_personal`); under
  `api-first` a subscription adapter of such a provider is not available, whoever registered it, so
  no billing switch goes to it.

The mark is one record, `personal-host.json`, in the local, non-roaming application data folder
under `Temrax\host` on Windows and in `~/.temrax/state/host` elsewhere. It is read exactly: version
1, kind `personal-host`, a digest of the host name and the user name, the provider ids in the
registry's form and the time it was written; a regular file, not a link, in real folders at that
place, and on POSIX the user's own and writable by no other user. `personalHostRecord` builds it;
the `temrax` CLI writes it with `temrax host mark-personal --subscription <ids>`.

## Keys

Key **names** come from the configuration (`models[].credentialName`, else the provider's
`credentials.names` entry), always in the `TEMRAX_` form. Values come from a `CredentialSource`:
`environmentCredentials(env)` reads exactly the named variable; `keyFileCredentials(files, names)`
reads the first existing file of the list, in dotenv form, only when a key is needed. It passes over
other names in the `TEMRAX_` form and refuses a file that holds a name of any other form. A value is held as a `Secret`, which serializes, prints and
inspects as `[REDACTED]`; details and answer texts are redacted of every key value used.

`checkConnection(provider, key, transport)` asks Anthropic, Google or OpenAI for its list of models
and answers `connected`, `refused` (400, 401 or 403) or `unconfirmed`. It makes one call to the fixed
address of the vendor, follows no redirect, ends after 15 seconds and passes on no text of the answer.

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

The `slot` option names a job directory of the supervisor, the folder of its job
records; it is no slot of the slots package. The job directory is persistent state,
not a fresh directory per attempt. All native writing adapters for one workplace must
use the same job directory, including subscription and API billing. On Windows it
must have the private owner ACL required by the supervisor. A rejected replacement
leaves the original job running. A failed end proof produces `end_unconfirmed`; there
is no restore, billing switch or fallback.

`wslLauncher({ executable, distribution, node, bridge, slot, codexHome })` uses the
Windows WSL executable and an explicit Linux Node executable and installed supervisor
bridge (`dist/src/wsl-bridge.js`). Its `slot` (a job directory of the supervisor) and
Codex home are Linux absolute paths.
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
confirmed end. Guarded QA admission requires both write and confirmed end before invoking
an adapter; billing switches and fallbacks recheck the next adapter before restore.
Unknown declarations cannot authorize a writing job.

Native tests run in the regular suite, including Linux CI. The optional WSL host
proof uses `TEMRAX_TEST_WSL`, a JSON object matching `WslOptions`; its `slot` is a
disposable parent folder, and each test uses a job directory of its own below it. It
exercises grandchild/orphan cancellation, blocked replacement and its allowed twin,
lossless paths, session home and actual Windows-executable refusal in a dedicated
interop-disabled WSL2 distribution.

## Jobs and `result.json`

`runJob(request, context)` runs one job and returns a schema-valid `result.json` value of
[`@temrax/schema`](https://github.com/temrax/temrax/blob/main/packages/schema/README.md) (version 1 or 3), the redacted answer text as evidence for the caller, and for `qa`
what happened to the workspace. The request carries the job id, operation, route, profiles,
prompt, the request bound to its view by `bindRequest` from that prompt, image count, limits and
the **binding** of that view: base, candidate and the hashes of diff, view and request. A binding,
prompt or bound request that do not belong together refuse the job with `view_unbound` before any
call. Every attempt records that view and request hash, its model,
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
- **Report state.** Read from the opening of a QA or role answer alone: its first line, with an
  optional `State:` or `Status:` label, or below an opening heading the next line that is not blank,
  there only with the label and with the end of the line, a dash or one of `.,;:!` behind it. An
  opening that names a second state, such as a list of the possible ones, or that opens a code block
  is none. What stands further down is not read. Otherwise `state_missing`.

## The `qa` writing job

Without a write description, QA uses the read-only functions and an isolated view.
Writing into the released checkout invalidates the answer.

A guarded QA job names its target files, the restricted-writer policy and a new state directory. Every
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

The project may set `router.budgetPolicy` in configuration version 9. The default
`stop` retains the hard API budget described below, including the checks before
each request and after the job. Earlier configurations always use this policy.
A per-run override cannot change the policy.

With `warn` the budget is a reporting threshold. A priced API request can start,
finish and switch as usual even after the budget has been spent. No budget
ceiling derived from the threshold goes to the client. A zero threshold warns
on any API spend. A model without a catalog price still cannot start an API
attempt. Time, prompt, answer and image limits stay hard.

If API spend strictly exceeds the threshold, `route`, `review run` and `qa`
include a single warning per affected job in the existing JSON output line,
even for a blocked job. For example, a job spending 12.34 USD against 10 USD
adds `"warnings":[{"code":"budget_exceeded","budgetUsd":10,"spentUsd":12.34}]`.
The amount sums the reported costs of API attempts. It excludes subscription
usage and reservations for missing usage.
The result and job record formats stay unchanged.

### Hard limits and the default budget

`RouterLimits` has the shape of the settings `router.limits.*` (`jobTimeoutMs`, `promptBytes`,
`answerBytes`), `router.budgetUsd.*` (`job`) and `router.imageLimit`. Configuration version 1
carries `router.timeoutMs` and `router.maxBudgetUsd`; `routerLimits(config.router)` maps them and
takes the other limits from `ROUTER_LIMIT_DEFAULTS`. Without `router.timeoutMs` a job has 30
minutes (1800000 ms). Each exceedance is a cause in the result:
`prompt_limit_exceeded` and `image_limit_exceeded` before any call; `time_limit_exceeded` when the
job's deadline passes, also for an answer that completed after it; `budget_exceeded` when the API
attempts have spent the job budget (no further API attempt starts, and the job halts before any
restore, so a writing job keeps its partial state; a zero budget, the default, allows none, and
the job's `message` names the field to set) or a finished attempt went above it;
`answer_limit_exceeded` for an answer above `answerBytes`; `output_limit_exceeded` for an answer
of `openai-agents-api` or `gemini-api` that was cut off at its output tokens or at the context window of
the model. Any other limit of a provider stays `limit_exceeded`.

Inside an API attempt the budget holds as well. Each API attempt receives what is left of the job
budget (`AttemptRequest.spend`) together with the rates that apply to its model: for OpenAI the
highest of the input, cached-input and both cache-write rates (the request leaves the cache
retention to the provider, so a 12-hour write may occur) and of the output and reasoning rates,
the long-context rates (`above`) for a request whose input reaches the long-context threshold, and
the cache-aware rates that price a reported usage (`usage`). For Anthropic the limit
keeps the highest rate of every tier. Under a budget, a model the catalog cannot price starts no API
attempt.
The Claude CLI receives the lower of its own limit and the remainder as its spending limit. The
OpenAI adapter keeps the budget with the usage the provider reports for each model response.
Before each response the provider counts its input (`POST /responses/input_tokens`, the same
request without the output settings); the worst case of the response is that count at the highest
input-side rate of the tier it reaches plus the most the request lets it generate reasoning included
(`max_output_tokens`), at the highest output-side rate of that tier. That is 128,000 tokens
(`MAX_OUTPUT_TOKENS`), what each OpenAI model of the catalog allows, or 32,000 where the remainder does
not cover 128,000.
The response starts only when what the attempt has spent plus that worst case stays within the
remainder; otherwise the attempt stops (`limit_exceeded`, reported with `budgetReached`) and the
job with `budget_exceeded`. What the attempt has spent is each finished response priced from its
reported usage (`usage.input_tokens`, `input_tokens_details.cached_tokens`, `cache_write_tokens`
and its split into the 30-minute and 12-hour tiers, `output_tokens` with the reasoning tokens in
them) at the tier that applied: above the long-context threshold the whole request at the
long-context rates. A detail the usage does not report is priced at the highest rate it may have; a
response without input and output counts, with more reasoning than output, with an error answer,
or that did not complete counts at least at its worst case, while every other response keeps its
reported cost. With 128,000 output tokens that is much, so after a lost answer the budget can be too
small for the next response or profile. A response that reports more input than was counted or more output than the limit,
each count read on its own, stops the attempt (`invalid_response`), because the worst case no
longer held; it counts at the bound of what it reported. Real spend therefore stays within the
budget, and the bound passes it by at most one response's worst case. The attempt reports what it
spent (`spentUsd`); dispatch counts the higher of that and the priced usage of the attempt.

## Isolation

The router has no dependency on an observer. A test loads the package entry in a child process and
records every module Node's resolver reaches: all of them belong to the router, `schema`, `core` or
`pricing` or `supervisor`.

The launcher resolves each released checkout and every absolute deny path before the Codex
argument vector is built. WSL conversion checks the Windows roundtrip; generated permission
text is never rewritten. The probe gate remains before every CLI attempt; for the Codex CLI under
`strict` it may answer from a remembered pass, and under `non-strict` it does not probe. A checkout whose
process end is unconfirmed is retained, because removing it could race the workload.
