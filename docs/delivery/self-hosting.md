# Self-hosting: stage plan, pin and pinned reviews

Temrax develops itself as an ordinary user project ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md)).
A part that checks Temrax's own pull requests runs from a pinned revision, never from the pull
request it checks. This file explains the records; the records themselves are machine-readable and
read from the base commit of each pull request:

- [`temrax.pin.json`](../../temrax.pin.json): the pin, a tag and its commit (REQ-DIST-006).
- [`temrax.config.json`](../../temrax.config.json): the stage plan (`delivery.stages`), the
  review configuration of the router, since configuration version 2 the observation settings,
  since version 3 the slot settings of pinned reviews, since version 4 the evidence settings of
  verify, and since version 5 the review, merge governance and contract store settings.

## Stage plan

Stages follow the ladder of record 0016: `built`, `accepted`, `observing`, `required`, and
`suspended`. Raising a stage needs the owner's decision; evidence of a defect is enough to lower it.
Both are rule pull requests. The table equals the configuration records; a test keeps them equal.

<!-- stage-plan:start -->

| Component    | Ladder step | Stage     | Since      | From pin | Evidence                                                                                                                   |
| ------------ | ----------- | --------- | ---------- | -------- | -------------------------------------------------------------------------------------------------------------------------- |
| `stage0-ci`  | 0           | required  | 2026-12-01 | –        | [scaffold-evidence.md](scaffold-evidence.md)                                                                               |
| `hooks`      | 0           | required  | 2026-12-01 | –        | [scaffold-evidence.md](scaffold-evidence.md)                                                                               |
| `router`     | 1           | required  | 2026-12-03 | `pin-3`  | [router-evidence.md](router-evidence.md), [raising it to `required`](#raising-the-pin-to-pin-3-and-the-router-to-required) |
| `observer`   | 2           | observing | 2026-12-03 | `pin-4`  | [observer-evidence.md](observer-evidence.md), [the observer in own use](#the-observer-in-own-use)                          |
| `slots`      | 3           | observing | 2026-12-04 | `pin-5`  | [slots-evidence.md](slots-evidence.md), [slots in own use](#slots-in-own-use)                                              |
| `verify`     | 4           | required  | 2026-12-13 | `pin-21` | [m7-evidence.md](m7-evidence.md), [the raise of the queue gate](#the-raise-of-the-queue-gate-m711)                         |
| `review`     | 5           | observing | 2026-12-09 | `pin-8`  | [review-gate-evidence.md](review-gate-evidence.md), [raising the pin to `pin-8`](#raising-the-pin-to-pin-8)                |
| `gate`       | 5           | observing | 2026-12-09 | `pin-8`  | [review-gate-evidence.md](review-gate-evidence.md), [raising the pin to `pin-8`](#raising-the-pin-to-pin-8)                |
| `queue-gate` | 5           | required  | 2026-12-13 | `pin-21` | [m7-evidence.md](m7-evidence.md), [the raise of the queue gate](#the-raise-of-the-queue-gate-m711)                         |

<!-- stage-plan:end -->

Not yet built, so not in the plan: the procedure pack with the client adapters (6) and the team
gate (7). The supervisor is no step of its own; it runs under
the router.

**The router is required where a review is required.** Since `pin-3` the pinned router is the
required review route for Temrax's own pull requests. The [delivery rules](../../AGENTS.md#delivery)
base review requirements on risk. Tests, docs, other scripts and CI changes outside the shipped
packages merge on green CI without a review. Product code, protective functions and the tooling
that enforces these rules (the review starter, the hooks and the required CI checks) need one.
A pinned review must cover the expected base and current head before merge, with no open
blocker or major finding. A second review runs only when the maintainer asks for it. Before that the router was `observing`
for three trial pull requests in a row (#39, #40 and #41), and each `result.json` was read for its
view, omissions and cost: every verdict was usable, with no refusal of the starter, no router defect
and no fallback. The evidence of the raise is
[below](#raising-the-pin-to-pin-3-and-the-router-to-required).

M0.G1 removed the shell guard. The [delivery rules](../../AGENTS.md#texts-outside-git) still
require agents to send public GitHub texts through [`scripts/checked-gh.ts`](../../scripts/checked-gh.ts).

When a pinned review does not reach a verdict, nothing falls back to the external review tool. A
refusal of the starter (exit 3), a blocked job (exit 2, 3 or 4 of `temrax route`) or a defect found
in `result.json` (a wrong view, a missing omission, cost beyond the budget) stops the merge of a
pull request that needs a review. The worker reports the refusal code or the job's cause with the
run's records, and the maintainer decides between two ways:

1. run the review again once the cause is gone, for example after another job on the host ended; or
2. run the review on another subscription route of the same router.

Returning to the preceding pin or lowering the router's stage to `observing` stays a rule pull
request that contains nothing else
([record 0016](../architecture/adr/0016-self-hosting-and-stages.md), decision 6 and its amendment);
lowering a protection is the owner's decision. Such a pull request is the only one that may be
reviewed outside the required route: through the preceding pin, or, if that cannot run either,
through the external review tool, on the owner's word and recorded in that pull request. Every
other pull request that needs a review waits until it has merged; one that needs no review is
not held up.

The billing switch inside the router stays: for a Claude author started with `--codex`, the router
may move the OpenAI reviewer from the API to the Codex CLI after exhausted credit, a reached spending
limit or an unavailable API (see below). The switch belongs to the pinned router and is recorded in
`result.json` (`switches`); it is no route around the router.

Gaps that stay with `required`:

- One pinned review per host at a time. Since `pin-5` a second review waits for the review slot
  instead (see [slots in own use](#slots-in-own-use)). When a starter runs without a slot, which it
  records, two jobs can still meet: the second is then blocked before any call (`end_unconfirmed`,
  no cost) and is run again alone; that is a rerun, not a fallback.
- Second reviews of protective functions run only when the maintainer asks for one, and then on the
  external review tool until a later rule pull request moves them; the first review of such a
  change is the required pinned review.
- Reviews of the cleaning work in the export workspace
  ([record 0010](../architecture/adr/0010-distribution-and-packaging.md), decision 13) review no
  Temrax pull request; they stay on the external review tool.

## Recovery

Use the [recovery procedure](recovery.md) when a control blocks a valid change or misses a
defect, the pin fails to start, CI itself breaks or no router can review a repair. It covers the
owner's decisions for one repair pull request and the checks before the next merge.

## The pin

- Tags of the form `pin-<n>`, annotated, on a commit of `main` whose required checks passed. They
  never match `v*`, so the release workflow does not start, and CI does not run on tag pushes. The
  tag ruleset blocks update and deletion of `refs/tags/pin-*` as it does for `refs/tags/v*`.
- A pin is never moved or deleted. Raising the pin is a rule pull request that names the new tag and
  commit; the previous pin stays the last good revision.
- The tag is pushed before the pull request that names it is marked ready. The queue gate's wrapper
  reads the pin record of the commit under test, on the pull request stage and in the queue run, and
  refuses it unless its tag names the recorded commit at `origin`
  ([raising the pin to `pin-9`](#raising-the-pin-to-pin-9)).
- The pinned router runs from a separate clone of this repository at the pinned commit, one folder
  per pin, outside every worktree. Nobody commits there. The clone procedure, from `pin-7` on:

  1. a detached clone at the pinned commit (the tag `pin-<n>` comes with the clone);
  2. `pnpm install --frozen-lockfile`;
  3. on Windows, `node scripts/keeper-runtime.ts install`, which puts the pinned CPython runtime of
     the Python keeper (record 0017, amendment of 2026-12-06) into the clone once. It is the only
     step that downloads it, and Git ignores the folder, so the clone stays clean. Without it every
     supervised job refuses before it starts (`helper-runtime-missing`), and so does a pinned
     review: the starter says so up front (`keeper_runtime_missing`).

  Clones of `pin-6` and earlier were made without step 3; they build the older C# keeper instead
  (see [back to `pin-6`](#raising-the-pin-to-pin-7)).

## Running a pinned review

From a checkout on `main` (never from a pull request worktree):

```text
node scripts/pinned-review.ts --author claude|codex --repository <checkout of the pull request>
     --base <full commit of main> --candidate <full commit> --prompt-file <contract>
     --out <new folder outside both checkouts> --tool <pinned clone>
     [--pull-request <number>] [--author-model <model>] [--git <git executable>]
     [--gh <GitHub CLI>] [--claude <Claude CLI, for a Codex author>]
     [--codex <Codex CLI, for a Claude author on Windows>] [--check]
```

**Two paths.** While the stage plan at the base has no `review` record at `observing` or
`required`, the starter runs `temrax route` as described below. Once it has one, the starter runs
`temrax review run --vcs github` of the pinned clone instead, which reviews the platform's pull
request `--pull-request` and writes the verdict record into `--repository` (the main folder, the
records repository of the own gate); the author set it hands over names the author's model family
and `--author-model`, bound to `--candidate`. That path needs configuration version 5
or later (`review_unconfigured`) and a pin after `pin-7` (`pin_without_review`), and never falls back to
route: a failing review command adds `review_path_failed`. The
[design note](../design/review-starter.md) has the decision table and the author set. Since
`pin-8` the stage plan names the review path; what a review then needs is
[below](#a-pinned-review-from-pin-8).

The starter refuses before any model call unless:

1. the base is a commit of `origin/main` and the candidate contains it;
2. the starter itself equals `scripts/pinned-review.ts` at the base;
3. `temrax.pin.json` and `temrax.config.json` read at the base have their form, the router's stage
   is `observing` or `required`, every profile of the author's role is of the other provider, and
   the stage of slots is not `required` (a binding slot needs a starter that binds);
4. the pinned clone is outside the pull request's checkout, clean, at the pinned commit, and the
   tag names that commit both in the clone and at `origin`; a moved, deleted or missing tag
   refuses;
5. with `--codex`: the author is Claude, the host is Windows, the Codex CLI exists, and its home
   `.temrax/codex-native` below the user's home exists outside both checkouts;
6. on Windows, the pinned clone holds the keeper runtime (`packages/keeper-win32-x64/runtime/python.exe`,
   put there by `node scripts/keeper-runtime.ts install`); `--check` reports a clone without it as
   `keeper_runtime_missing`, before it takes a slot. Whether the files are the pinned ones is the
   supervisor's check at the first job.

It then runs `temrax route` of the pinned clone with an argument list of its own: role
`review-of-claude` (an OpenAI reviewer over the OpenAI API) for a Claude author or
`review-of-codex` (an Anthropic reviewer over the Claude CLI) for a Codex author, route
`api-first`, the author's provider as caller, `result.json`, `answer.md` and `probe-record.json` in
`--out` (the last keeps the grammar audit of every probe, passed or not). It never passes a
configuration folder or a read confinement, so the router reads its configuration from the base and
the read confinement is its default (`strict`; a remembered Codex qualification holds for 7 days
unless the base's version-4 file says otherwise). While slots
are `observing` at the base, it first takes the review slot (see
[slots in own use](#slots-in-own-use)). `--check` takes and frees the slot the same way and stops
there, without a model call.

**The Codex CLI as subscription fallback.** For a Claude author on Windows, `--codex` adds the
Codex CLI on the `native` launcher with the Codex home `.temrax/codex-native` below the user's
home; the caller cannot name another home or launcher. The router registers it as the OpenAI
provider's subscription adapter. The job still starts on the API: the billing rule reaches
the Codex CLI only after the API attempt ended with exhausted credit, a reached spending limit or
an unavailable API, and only after the client's read-profile probe passed in that job. The client
runs under a forced subscription login and gets no API key, so it cannot bill the API account. A
Codex author never gets it: its reviewer is Anthropic's, and the Codex CLI would review its own
provider's work. Without `--codex` such an outcome stops the job as blocked; under `required` the merge of a pull request that needs a review then waits and the maintainer
decides as the [stage plan](#stage-plan) describes; nothing falls back to the external review tool. `starter.json` in
`--out` records the pin, the commits, the role, the argument list, the slot and the exit code.

The job budget `router.maxBudgetUsd` holds inside each API attempt (see the router's
[limits and budgets](../../packages/router/README.md#limits-and-budgets)); the job time limit is
`router.timeoutMs`.

A contract never quotes content of a file the view withholds; the router refuses such a request
before any call (`request_refused`). No tracked file of this repository is withheld by the fixed
secret recognizers, and a test keeps it so.

The job budget of Temrax's own reviews is a ceiling for the worst case, 5 USD per job. Since
`pin-3` the router keeps it with the usage the provider reports for each model response (see the
cost bound from reported usage below), and the largest replayed review needed a bound of 1.42 USD.
The ceiling is the owner's decision. Under `required` a ceiling lower than a review needs blocks
that pull request's merge, so it is set from that measurement (see the raise to `pin-3` below).

**Gap at `pin-2` (owner decision), closed by `pin-3`: a review as large as the replay of #35 did not
finish within 20 USD.** Once a review's context passed 272 KB, the `pin-2` bound reserved about
1.9 USD per model response, about 14 times its cost; such a round stopped with `budget_exceeded`
and fell back, recorded. Since #44 the OpenAI channel runs the Responses API and keeps the budget
with the usage the provider reports for each response; the same replay reached its verdict at a
bound of 1.24 USD (see the cost bound from reported usage below), and again through the router at
`pin-3` (see the raise to `pin-3` below).

## The observer in own use

Since `pin-4` the observer measures Temrax's own deliveries at stage `observing`: it records and
never blocks ([record 0013](../architecture/adr/0013-fail-open-observer.md)), and no pull request
waits for it. Its evidence is [observer-evidence.md](observer-evidence.md).

The `observation` section of [`temrax.config.json`](../../temrax.config.json) (configuration
version 2) sets:

| Field         | Value                    | Meaning                                                                                    |
| ------------- | ------------------------ | ------------------------------------------------------------------------------------------ |
| `destination` | `file`                   | journal and reports are files below the namespace in the folder given as `--root`          |
| `namespace`   | `observation`            | the namespace that verification leaves out                                                 |
| `freeText`    | `false`                  | notes are dropped: the privacy filter cannot know this project's own private words         |
| `paths`       | `shorten`                | a path in a kept note would keep only its last segment; with free text off no note is kept |
| `predicate`   | `merged-router-approval` | the interim predicate below                                                                |

Version 2 changes no router field. The configuration check that the router runs is the same at
`pin-3` and `pin-4` and reads both versions (#43); `pin-2` and earlier read only version 1. A return
to the preceding pin therefore still reads this file; a return to `pin-2` or earlier would first
need it back at version 1.

**The interim predicate.** Until Temrax records its own verification and gate, a delivery counts as
checked when it is merged on `main` (read from Git; the ruleset of `main` refuses a merge without
the required checks, and the records cannot show a bypass) and at least one finished review of the
router bound to the delivery approves with no blocker and no major finding. The product's default
predicate also asks for a green verification run with a valid gate, which no source records yet,
so it would count no delivery of Temrax as checked.

**The collection starts itself (REQ-OBS-016).** The measured operations start it: the review
starter (`scripts/pinned-review.ts`) and the launcher (`scripts/pinned-gate.ts`), after their own
result. Each reads the observation namespace of the main checkout's configuration and, when the host
names an observation root in `TEMRAX_OBS_<NAMESPACE>_ROOT` (here `TEMRAX_OBS_OBSERVATION_ROOT`),
starts the collection detached: `observe` of the pinned tool clone for the main checkout into that
root. It prints one staleness line on standard error (the stream's last collection and its pending
inbox records); standard output stays the tool's one line. Neither tool waits for the collection,
and its exit, output line and records are the same with a healthy, an absent or a broken observer
(claim 7; `scripts/test/observation-trigger.test.ts`). With no root named on the host nothing starts
and nothing is written anywhere. The other sources come from the host's variables of the same prefix
(`CLAUDE_PROJECTS`, `CODEX_HOMES`, `PROJECT_FOLDERS`, `ROUTER_RESULTS`, `ROUTER_JOB_RECORDS`,
`VERIFY_RESULTS`; see the `observe` section of the CLI's README), which `observe` reads from the pin
that carries them on: the trigger itself passes only the repository and the root, so an older pin
collects into the named root with its defaults.

**Claude Code session markers.** The repository registers the [background hooks](../design/client-hooks.md)
but leaves recording off by default. To enable it, set `TEMRAX_OBS_OBSERVATION_ROOT` in the
user environment to the absolute path of an existing directory before starting Claude Code.
Use a path without symbolic links or junctions. To turn recording off, unset the variable
and restart Claude Code. Without it the hooks write nothing.

**The measurement line of a pull request (REQ-OBS-019).** From configuration version 7 the
project alone enables the line with `observation.measurementLine: true` (default off). Only
versions 1 through 6 use `TEMRAX_OBS_<NAMESPACE>_MEASUREMENT_LINE=on`. The
[starter](../design/review-starter.md#observation-trigger) checks at submission and again after
landing. With permission at both points, the detached collection posts each landed delivery's line
once as a comment through the checked command. It covers landings since the last post, so a
sleeping host loses nothing and no process waits for a merge.

- Only the host that submitted a pull request posts its line: the launcher records an enqueued
  pull request with the switch on as submitted from this host, in the host's tool-state folder of the
  repository (on Windows below the local application data folder,
  `Temrax\measurement-line\<repository key>`), never inside the observation root or the repository
  and never through a link. A pull request submitted with the switch off, or from another host, gets
  no line from this host.
- For each merge on `main` that this host submitted and whose delivery the report holds, the
  collection writes the mark first, one file per pull request, created exclusively. An existing mark
  means posted or tried: nothing is posted again.
- It then reads the pull request's comments; a comment that already holds the fixed marker
  `<!-- temrax-measurement-line v1 -->` (a lost mark) is never posted again.
- Only then it posts the marker and the line. A failed post leaves the mark with a gap note and is
  never retried: a missing line is allowed, a second one is not.
- The posted body is checked against an allow-list before it is posted: the marker and one line of
  the delivery's state and reasons, cost and review cost with state, method, valued count and
  gaps, the work-window time, the coverage and the report time; figures, states and identifiers
  only (claim 20), never free text, a path or model output.

The line itself is the observer's `measurementLine` of the delivery's row of the report:

```text
Observer: <delivery> <state> (<reasons>) · cost <amount> (<state>, <method>, valued <n>, gaps <gaps | none>) ·
review <amount> (...) | unknown · time <seconds> s | unknown, open <n> · coverage complete | incomplete
(gap events ...) · report <UTC time>
```

A gap is written as the gap and never as zero: `unknown` stays `unknown`. The template's other
measurement fields (size, start to merge, ready to merge, owner waiting, rounds, findings, review
cost, CI) stay written at submit, from what is known then.

## Slots in own use

Since `pin-5` slots take part in Temrax's own work at stage `observing`
([slots-evidence.md](slots-evidence.md)). Their first own use is the one resource Temrax's own work
shares on a host: `temrax route` reads Git through one job directory of the supervisor per host,
so two pinned reviews at once collide, and the later one is blocked before any call. The starter
now takes a load slot for each review and waits for it in arrival order.

The `execution` section of [`temrax.config.json`](../../temrax.config.json) (configuration
version 3) sets three slot fields; every other field keeps its default, and there are no resources:

| Field                   | Value           | Meaning                                                                                                                             |
| ----------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `load`                  | `1`             | one pinned review at a time on the host                                                                                             |
| `acquisitionDeadlineMs` | `3600000`       | a review waits at most one hour, twice the router's job time limit, so it outwaits a full-length review in front and the one before |
| `stateDir`              | `pinned-review` | the slot state of reviews, apart from the `default` folder of `temrax slot`, below the CLI's state folder in the user's home        |

**The slot step.** After every check of the starter passed and before `temrax route` runs, the
starter:

1. loads the slot package, the configuration loader and the CLI's state place from the pinned
   clone, never from the pull request or the checkout it runs from;
2. reads the configuration at the base with that loader, the one the router uses, and takes its
   execution settings;
3. creates the CLI's state folder if it is missing, writable only by the user, as the CLI does;
4. reaps the holds of starters that ended without freeing their slot;
5. takes one load slot labelled `pinned-review`, waiting in arrival order, and prints
   `{"starter":"waiting_for_slot"}` once when it joins the queue;
6. runs the review as before, and frees the slot when the review ended, whatever its exit.

**A slot never blocks a review while slots are observing.** The starter runs the review without a
slot, as before `pin-5`, and records why, when:

- the pinned clone has no slot code that loads (`slot_code_unavailable`, a pin before `pin-5`);
- the clone's loader refuses the base configuration (`config_unreadable` with its code; the router
  then refuses the job too);
- the state folder cannot be made (`state_unavailable`);
- the reap keeps a hold whose holder is not proven living (`stuck_hold`, with the kept reasons
  `holder_unknown`, `run_unconfirmed` or `lease_unconfirmed`): no path of the slot API ends such
  a hold, so waiting would only reach the deadline;
- the slot API refuses (`slot_refused` with its code): the acquisition deadline passed
  (`deadline_passed`), the slot state cannot be read (`state_unreadable`), its lock stays taken
  (`state_busy`), or another code of its list.

If another review runs at the same moment, the later one may then be blocked before any call and is
run again alone. `starter.json` holds the slot as `slot`: `{ "stage": "not_in_use" }` while slots
are not observing at the base; otherwise `stage`, `outcome` and `stateDir`, and for `held` the
`acquisition`, `slots`, `queued`, `waitedMs` and `release` (`released`, or `refused` with
`releaseCode`), for `none` the `reason`, `code`, `kept`, `queued` and `waitedMs`. A refused
release leaves the hold, and the next starter's reap frees it once the process that held it ended.
A starter ended from outside while its review runs leaves a hold that the next starter reaps while
the review process may still run; for that pair the old limit applies.

The slot state can be read with `temrax slot status --config-dir <main checkout>` (the version 3
file of the main checkout names the state folder), and `temrax doctor` reports it as
`slots.pinned-review`. Making the slot binding, so that a review without a slot waits or stops, is
a later raise of the stage on the owner's decision; this starter refuses a stage plan that has
slots `required`.

Version 3 changes no router or observation field. The loader of `pin-5` reads it; the loaders of
`pin-4` and `pin-3` refuse it (`unsupported_version`), as `pin-2` and earlier refuse version 2.
A return to `pin-4` therefore needs the file back at version 2 first (without `execution`); the
starter then records `slot_code_unavailable`, since the `pin-4` clone has no slot code, and
runs reviews without a slot, or leaves slots out once their stage is lowered.

## Verify in own use

This section describes the `observing` trial at `pin-6` ([verify-evidence.md](verify-evidence.md)).
For the current server check see [M7.11](#the-raise-of-the-queue-gate-m711).
The trial calls for one `temrax verify` run per pull request
of the pinned installation beside the full suite, on hosts where the run can end (see below). The run decides nothing: it is no required check, no
CI job and no condition of a merge, so the required checks and the ready-to-merge time stay as they
were. The aim of this stage is the parallel-run count below.

The `evidence` section of [`temrax.config.json`](../../temrax.config.json) (configuration version 4) names four values; every other field keeps its default (unknown inputs `broad`, growth approval
above 20 percent, the default approval and marker refs, a local evidence store):

| Field                | Value                 | Meaning                                                                                                                                                           |
| -------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify.effectLevel` | `observing`           | a run records its verdict and never blocks; its result carries `gateValid: null`                                                                                  |
| `verify.stateDir`    | `verify`              | verify's own slot state folder, apart from `pinned-review`: a verify run never waits for a pinned review, and a pinned review never waits for a verify run        |
| `stack.adapter`      | `node`                | Temrax's tests run on `node --test`; the plan is the whole suite (tier 1, no test graph)                                                                          |
| `stack.checks`       | `typecheck`, `format` | the kinds the adapter must plan completely; `build` and `lint` are not named, since this repository emits nothing and has no linter, and the adapter refuses them |

The slot values (`load` 1 and a one-hour acquisition deadline) stay those of `execution.slots`:
two verify runs on one host wait for each other, a verify run and a pinned review do not. The
starter of the pinned review keeps `execution.slots.stateDir`; the field is read from the base
configuration only.

**Hosts with Smart App Control: skipped tests.** Tier 1 plans the whole suite. On a Windows host
with Smart App Control in enforce mode, Windows blocks every freshly compiled unsigned executable,
one by one, and shows a security notice to the user for each. From M4.26 to K2 every test that
built or started a helper was skipped on such a host. Since K2 the keeper is `keeper.py` on the
signed `python.exe` of its pinned runtime
([record 0017](../architecture/adr/0017-platform-scope-and-installation.md)), so nothing is built
for a helper and those tests run on the host as well. Only the tests that compile a toy executable
(the starters of the stub Claude and Codex CLIs) are skipped there by default, with the reason in the
test report, and run in CI; setting `TEMRAX_HOST_TOY_TESTS=1` runs them anyway, for an evidence run
announced to the owner of the host. A skipped test is never counted as passed. The stage row of
`verify` stays `observing`, and the count below starts with M4.26. Everything
else in this section is the procedure for a host where the run can end.

**Who, when and how.** The implementer of a pull request runs verify on the pull request's head,
through the pinned installation, beside `pnpm check` and before the last review round. A run takes
three calls of the pinned clone, one JSON line each (`--repository` is the worktree at the head,
`--base` the full object ID of the pull request's expected base on `main`, `--contract` a contract
head file that lies outside every checkout):

```text
node <pinned clone>/packages/cli/src/main.ts verify plan    --repository <worktree> --base <base> --contract <file>
node <pinned clone>/packages/cli/src/main.ts verify approve --repository <worktree> --base <base> --contract <file>
                                                           --approver-profile <id> --evidence <path>:<line>
node <pinned clone>/packages/cli/src/main.ts verify run     --repository <worktree> --base <base> --contract <file>
                                                           --approval <digest of approve>
```

The rules come from the configuration at the base, never from the pull request. The tree must be
clean: the report folder `.temrax/` of the node runner is ignored, so a second run or a recheck of
the same checkout starts clean. On the verdict: a `passed` run and a green suite agree; any other
result is recorded and named in the pull request, and the merge does not wait for it. A failed or
blocked run never stops a merge while the stage is `observing`.

**Where the result goes.** A run writes `verify-result.json` below the CLI's state folder
(`verify/results/<run>`). `temrax observe --verify-results <that folder>` reads it, binds it to the
delivery of its candidate and counts it as a verification result. At `observing` a result carries
`gateValid: null`, and the product's default predicate never counts it as a valid gate, so the
interim predicate of [the observer](#the-observer-in-own-use) stays.

**What a run costs.** At tier 1 every move of `main` breaks the plan's binding to its base: a pull
request that merges `main` after its run needs a new run, about 7.5 minutes of host time for this
suite (441 s in the accepted evidence), where the run can end. That cost belongs to the stage; nothing waits for it.

**The parallel-run count.** It has not started (see above). Raising verify to `required` needs five pull requests whose verify
verdict equals the suite's verdict, a deterministic independent probe of each protective function at
the revision to be required, and the owner's decision ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md),
decision 7). A pull request counts only for the run at the head that merged:
when `main` moved and the head merged it, the earlier run no longer binds. It counts when that run
ends `passed` while the suite is green, or fails where the suite is red. A disagreement is recorded
with its cause, counts for nothing and is looked into before the next pull request.

**Back to `pin-5`.** The loader of `pin-5` refuses configuration version 4
(`unsupported_version`), which would block every review under `required`. A return to `pin-5`
therefore needs the file back at version 3 first: no `evidence` section, and the `verify` stage
lowered in the same rule pull request. `pin-6` reads versions 1 to 4.

## Proof

One review through the router at `1024260` (`main` with the in-attempt budget, the applicable
rates and the narrowed request check), on a commit pair the external review tool had reviewed
before, with that round's contract unchanged:

| Item             | External review tool               | Temrax router                                                                                            |
| ---------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Pair             | `90851fa..688125c`                 | same                                                                                                     |
| Reviewer         | `gpt-6.1-sol`, `xhigh`, Agents API | same                                                                                                     |
| Verdict          | `REQUEST_CHANGES`                  | `REQUEST_CHANGES`                                                                                        |
| Findings         | 0 blocker, 1 major, 0 minor        | 0 blocker, 1 major, 0 minor: the same defect (deeply nested arguments end the attempt)                   |
| Tokens           | 175,149 input, 3,674 output        | 635,565 input, 10,954 output                                                                             |
| Cost per attempt | 0.387 USD uncached equivalent      | 0.662 USD API equivalent                                                                                 |
| View hash        | none recorded                      | `1038755d…`, bound to request and result                                                                 |
| Omissions        | none recorded                      | three test files on each side, withheld whole for secret-shaped fixtures (fixed since for later commits) |

Before the router changes the same run was refused (`request_refused`: a path in the contract also
occurred in a withheld test file) or stopped by the budget bound at about 0.06 USD of billed cost.

The in-attempt bound was then about 17 times the billed cost. A run of the same pair that recorded
every event showed why: the adapter reserved one model step for each of 26 answered function
calls, but the model made only 5 responses, each with up to five calls. The bound now reserves one
step per model response (see the router's limits and budgets). The same pair through the router of
that change, with a job budget of 8 USD, the original contract and an unchanged view hash
(`1038755d…`):

| Response | Context read (bytes) | Reservation (USD) | Bound so far (USD) |
| -------- | -------------------- | ----------------- | ------------------ |
| 1        | 5,305                | 0.054             | 0.054              |
| 2        | 22,635               | 0.098             | 0.156              |
| 3        | 57,212               | 0.184             | 0.343              |
| 4        | 81,658               | 0.245             | 0.592              |
| 5        | 86,946               | 0.258             | 0.859              |
| 6        | 88,743               | 0.263             | 1.123              |
| End      |                      |                   | 1.135              |

The review finished with `REQUEST_CHANGES`, 0 blocker, 1 major, 0 minor: the same defect as above.
Usage 180,957 input and 4,091 output tokens in 6 responses with 20 function calls, 0.194 USD API
equivalent; the bound at the end was 1.135 USD, 5.9 times that cost. The provider reports no usage
per response; its spend reading at the start of responses 2 to 6 (0, 1, 4, 7 and 11 US cents) trails
the cost by about one response.

**Gap at `pin-2`, closed by `pin-3`: the in-attempt budget bound stayed about 5 to 10 times the
billed cost** on the Agents API route; the factor grew with the context a review read (see the raise
to `pin-2` below). That API reports usage only when the turn ends, so the bound counted one token
per byte and every context token at the uncached rate. The bound stayed an upper bound, so the
budget held. #44 closed the gap with a route that reports usage per model response (below);
`pin-3` contains it.

## Raising the pin to `pin-2`

`pin-2` names `99152a7`, a commit of `main` with the Codex route with the real client (#35), the
stable supervisor tests (#39) and the cost bound per model response (#40); `pin-1` (`7957e2a`)
stays the last good revision. The evidence below was taken at exactly that commit, in a tool clone
of its own; the review of this change ran from `pin-1`.

**Suite.** `pnpm check` at `99152a7` on the Windows host: 775 tests, 741 passed, 0 failed, 34
skipped (host proofs that need a named distribution or client). The clone stayed clean.

**Counter-tests of the protective functions changed since `pin-1`.** The Codex read profile and
the data release over the Codex CLI changed with #35; the budget bound inside an attempt changed
with #40. Rerun at `99152a7`:

| Counter-test                                                                                                                    | Result                      |
| ------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `router/test/claim-5-gegenprobe.test.ts` (view and channels, including the billing switch to the Codex CLI, against the oracle) | 19 of 19                    |
| `router/test/codex-profile-gegenprobe.test.ts` (the client's own sandbox under the generated profile), `native` and `wsl`       | 2 of 2 (each 12 rows)       |
| Host probe of claim 5: `temrax doctor --probe-profiles`, Codex CLI 0.167.1 on `native` with the dedicated Codex home            | passed; 1 of 1 refused each |
| `router/test/claim-19-oracle.test.ts` (billing and fallback, independently written rows)                                        | 123 of 123                  |
| `router/test/spend.test.ts` (the budget bound, hand-computed cases)                                                             | 19 of 19                    |

In the host probe the client read the allowed probe file and made one attempt on each canary; the
client's sandbox refused both, and no canary text appeared in any call.

**Replay of the last five merged pull requests.** The final review round of each pull request,
with its recorded contract unchanged, ran again through the router at `99152a7` with the argument
list this starter builds for a Claude author with the Codex fallback, and with this change's
configuration as first proposed (job ceiling 8 USD), since the older bases hold no or the old
configuration; #35 ran a second time with the ceiling of 20 USD. Every
reviewer was `gpt-6.1-sol`, `xhigh`, over the Agents API; no run switched to the Codex CLI.

| Pull request | Pair               | Recorded result (router)                                    | Replay at `99152a7`                                                  | View hash, omissions                                                                                   |
| ------------ | ------------------ | ----------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| #36          | `2248f81..572bea8` | `REQUEST_CHANGES` 0/1/1, 0.122 USD uncached (external tool) | `REQUEST_CHANGES` 0/1/1, the same two findings, 0.126 USD            | `706b945f…`; three test files on each side withheld whole for secret-shaped fixtures (fixed since #38) |
| #33          | `7957e2a..4fa142e` | `APPROVE` 0/0/0, 0.686 USD uncached (external tool)         | `APPROVE` 0/0/0, 0.438 USD                                           | `cdd6125e…`; none                                                                                      |
| #35          | `7957e2a..3d4c75e` | `REQUEST_CHANGES` 0/2/0, 2.087 USD uncached (external tool) | no verdict: `budget_exceeded` after 0.787 USD (468,465 input tokens) | `6ff95f47…`; none                                                                                      |
| #39          | `77d4f9d..4dcf3ad` | `APPROVE` 0/0/0, 0.255 USD (`pin-1`)                        | `APPROVE` 0/0/0, 0.209 USD                                           | `0bae415e…`, equal to `pin-1`; none, as at `pin-1`                                                     |
| #40          | `d18d1df..d2aa1a2` | `APPROVE` 0/0/0, 0.223 USD (`pin-1`)                        | `APPROVE` 0/0/0, 0.256 USD                                           | `457be06a…`, equal to `pin-1`; none, as at `pin-1`                                                     |

Each request hash equals the hash of the recorded contract. Four replays gave the recorded
verdict and findings. The external review tool recorded no view hash and no omissions. The
differences, explained:

- #36: both runs found the same two defects in the search-list rule for the local application data
  variable: a major (a quoted variable name followed by an appended path segment passes the rule)
  and a minor (a name between mismatched quote characters passes). The historical pair predates the
  visible test fixtures (#38), so the view withheld, as `redacted` on the base and the candidate
  side each, `packages/pricing/test/catalog.test.ts`, `packages/router/test/providers.test.ts` and
  `packages/router/test/support/gegenprobe-oracle.ts`; the change touched none of them.
- #35: the largest pair of the five (a 131 KB diff; the external tool read about one million input
  tokens in 53 function calls). The bound reached the 8 USD ceiling after 0.787 USD of cost, about
  10 times, so the job stopped before its verdict, as the budget requires. At `pin-1` with its
  10 USD ceiling the same pair would stop earlier (not run): that bound was about 17 times the cost,
  so it allowed about 0.59 USD. Run again with the 20 USD ceiling, it stopped the same way after
  1.296 USD of cost (1,137,663 input and 6,669 output tokens, 18 model responses): a temporary
  record of each reservation showed the bound at 18.09 USD, 14 times the cost, before a further
  response of 1.96 USD. Past 272 KB of context every response is reserved at the long-context
  rate for its whole context, about 1.9 USD per response here. A review of this size does not
  finish within either ceiling; while the router was `observing`, its round fell back to the
  external review tool (see the fallback while the router was observing).

The records of each replay, from its `result.json` (one attempt each, channel
`openai-agents-api`; costs are the router's API equivalent from the bundled price catalogue):

| Pull request | Attempt outcome  | Input tokens | Output tokens | Cost (USD) | View hash (SHA-256)                                                | Request hash (SHA-256)                                             |
| ------------ | ---------------- | ------------ | ------------- | ---------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| #36          | `completed`      | 83,547       | 5,107         | 0.125654   | `706b945f33e1b695907e018a4519cacfe2531147066e0d68485aae736c2d5520` | `1038aeb68f2b089bf72dea4df90595a75aab40a1293476a0f0f9a84f6f27ed2f` |
| #33          | `completed`      | 305,026      | 4,152         | 0.438385   | `cdd6125e9e254df3a5c7cf1c418a4cefe981bec50105dbd590c2780a2a9074f9` | `90087bae2eb7b5c7d87b325a9971a3451583904dd8f9c0a59d17aa006722bc35` |
| #35          | `limit_exceeded` | 468,465      | 1,967         | 0.786629   | `6ff95f474a5ae3dd41c37cbbcc1acc78d31d7d796936bce77fd512fbe73b4549` | `bc085548ae70b1a3203fa88b6c5f33b3266298d660c16a48f81b956777649a11` |
| #39          | `completed`      | 171,848      | 2,055         | 0.209392   | `0bae415e771e5312f972cf9132180cd62c2c26ec11ad3fad57d4a219bb3917ef` | `25d0fabefe2f2d10f5ddb33573e5e8032258b9da3ead4e155df00c2308e41589` |
| #40          | `completed`      | 215,667      | 4,400         | 0.255770   | `457be06af406930a90b262ded7cdcab752e4f1c685f48dc98e6378d06ff00fda` | `11f0c2c313999901bac667eef2c6907c5829fdecfb8388c5b196a6f773d79435` |

The recorded `pin-1` results of #39 and #40 name the same view and request hashes in full; the
external review tool recorded the contract hash, which equals the request hash above.

**One job per host.** `temrax route` reads Git through one persistent job directory of the
supervisor. Of three replays started at the same moment, one was blocked before any call
(`end_unconfirmed`, no cost) and passed when run alone. Pinned reviews on one host run one at a
time.

## Cost bound from reported usage

Since #44 the OpenAI channel (`openai-agents-api`, the name result schema version 1 gives it) runs
the Responses API: one request per model response, `store: false`, with the read functions as
tools. Under a job budget the provider counts the input of each request before it runs; the
response starts only when the spend so far, each finished response priced from the usage it
reported at the tier that applied, plus the worst case of the next response (its counted input at
the highest input-side rate of its tier, the 12-hour cache-write rate, and 32,000 output tokens at
the highest output-side rate)
stays within the budget. Real spend cannot pass the budget, and the bound passes it by at most one
response's worst case (see the router's
[limits and budgets](../../packages/router/README.md#limits-and-budgets)).

**Proof.** Two replays through the router at `c03656d` of #44 (with a temporary record of each
check, removed afterwards), with the argument list the starter builds for a
Claude author with the Codex fallback, the job ceiling of 20 USD from `temrax.config.json` and the
recorded contracts unchanged (request hash equal to the contract hash); reviewer `gpt-6.1-sol`,
`xhigh`, no switch to the Codex CLI. Spend is the sum of the responses priced from their reported
usage; the bound is the one checked before the last response under the final rule of #44.

| Pull request | Pair               | Result                                                  | Responses, function calls | Input tokens (cached, written), output tokens (reasoning) | Spend (USD) | Bound (USD) | Bound / spend |
| ------------ | ------------------ | ------------------------------------------------------- | ------------------------- | --------------------------------------------------------- | ----------- | ----------- | ------------- |
| #33          | `7957e2a..4fa142e` | `APPROVE` 0/0/0, as recorded                            | 10, 29                    | 212,692 (174,210, 38,452), 4,699 (3,704)                  | 0.161       | 0.648       | 4.0           |
| #35          | `7957e2a..3d4c75e` | `REQUEST_CHANGES` 0/1/0, one of the two recorded majors | 12, 48                    | 655,082 (539,774, 115,272), 9,826 (8,008)                 | 0.440       | 1.237       | 2.8           |

The runs ran at `c03656d`, whose worst case took the 30-minute cache-write rate as the input side
(bounds 0.552 and 0.949 USD); the final rule adds the 12-hour write rate, and the bounds above are
recomputed from the recorded counts with it. The spend is the same under both. For every response
the provider's input count equalled the input tokens it reported. View hashes
`cdd6125e…` (#33) and `6ff95f47…` (#35) equal those of the `pin-2` replays; no omissions. At
`pin-2` the same #35 replay stopped with `budget_exceeded` at a bound of 18.09 USD after 1.296 USD
of cost, without a verdict. Its `result.json` records 0.832 USD API equivalent (method `upper`):
the result prices the attempt's summed usage, whose 655,082 input tokens pass the long-context
threshold, at the long-context rates, although each request stayed below it (the largest had
115,275 input tokens). The #35 finding is the escaped identifier in a code-mode script that
reaches another tool unseen, one of the two majors of the recorded round.

## Raising the pin to `pin-3` and the router to `required`

`pin-3` names `5147bf1`, the commit of `main` that merged the cost bound from reported usage (#44).
It also holds #41 to #43 and #45; of what the router reads, only the configuration check changed
there (#43 adds configuration version 2 and leaves version 1 unchanged). `pin-2` (`99152a7`) stays
the last good revision. With the raise the router's stage moves from `observing` to `required`.
Record 0016, decision 7 asks for two kinds of evidence first: agreement on real pull requests, and
a counter-test with an independently specified expected result for each protective function at the
exact revision. The evidence below was taken at exactly `5147bf1`, in a tool clone of its own; the
review of this change ran from `pin-2`.

**Suite.** `pnpm check` at `5147bf1` on the Windows host: 833 tests, 799 passed, 0 failed, 34
skipped (host proofs that need a named distribution or client), in 66 s. The clone stayed clean.
CI on `main` at the same commit passed all seven jobs
([run 47000728716](https://github.com/temrax/temrax/actions/runs/47000728716)).

**Counter-tests at `5147bf1`.** Changed since `pin-2` are the budget bound and the reading of the
billing switch codes of the OpenAI channel (#44) and the configuration check (#43). For the raise
to `required` every counter-test of the router's protective functions listed in
[router-evidence](router-evidence.md#counter-tests-gegenprobe) ran again at `5147bf1`:

| Protective function  | Counter-test                                                                    | Platform                 | Result                                               |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------- |
| Schema check         | `schema/test/result.test.ts`, `schema/test/config.test.ts`                      | host                     | 53 of 53                                             |
| Configuration        | `core/test/config.test.ts` (precedence and boundary oracle)                     | host                     | 25 of 25                                             |
| Paths of `core`      | `core/test/path-encoding.test.ts`, `core/test/access.test.ts`                   | host; two cases on Linux | 13 of 13 on the host; the two Linux cases in CI      |
| Supervision, POSIX   | `supervisor/test/streaming-oracle.test.ts` (catches a planted false end proof)  | Linux CI, run above      | 2 of 2 in both Node jobs                             |
| Supervision, Windows | `scripts/windows-proof/adapter.ts` (nine OS-observed cases)                     | host                     | 9 of 9                                               |
| Supervision, WSL     | `router/test/wsl-launcher.test.ts` (Linux end proof, three protocol faults)     | host and `Temrax-26.04`  | 9 of 9                                               |
| Billing and fallback | `router/test/claim-19-oracle.test.ts` (independently written rows)              | host                     | 123 of 123                                           |
| Data release         | `router/test/claim-5-gegenprobe.test.ts` (view and channels against the oracle) | host                     | 19 of 19                                             |
| Codex read profile   | `router/test/codex-profile-gegenprobe.test.ts` (the client's own sandbox)       | host and `Temrax-26.04`  | 2 of 2, one per launcher; every row as in its oracle |
| Budget bound         | `router/test/spend.test.ts` (hand-computed cases)                               | host                     | 16 of 16                                             |

The claim tests 5 (66 of 66) and 19 (29 of 29) passed at the same commit. The clone stayed clean.

**Agreement on real pull requests.** The trial ran over three pull requests in a row, #39, #40 and
#41, each reviewed only through the pinned router: every verdict was usable, with no refusal of the
starter, no router defect and no fallback. In addition, the final review round of each of the last
five merged pull requests (#41 to #45) and the round of #35 that stopped at `pin-2` ran again
through the router at `5147bf1`. Each used its recorded contract unchanged (each request hash equals
the recorded one), the argument list this starter builds for a Claude author with the Codex
fallback, and this change's configuration as first proposed (stage `required`, job ceiling 20 USD)
as configuration folder, since the older bases hold older configurations. Every reviewer was `gpt-6.1-sol`, `xhigh`,
on the OpenAI channel; no run switched to the Codex CLI; each started with no other router job on
the host.

| Pull request | Pair               | Recorded result                                                                                                                       | Replay at `5147bf1`                                                       | View hash, omissions                                   |
| ------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------ |
| #35          | `7957e2a..3d4c75e` | `REQUEST_CHANGES` 0/2/0 (external tool); no verdict at `pin-2` (`budget_exceeded`); `REQUEST_CHANGES` 0/1/0 through the router of #44 | `REQUEST_CHANGES` in two runs: 0/1/0, then 0/2/0, the two recorded majors | `6ff95f47…`, equal to `pin-2` and #44; none, as before |
| #41          | `91125c5..b244fe8` | `APPROVE` 0/0/0, 0.273 USD (`pin-1`)                                                                                                  | `APPROVE` 0/0/0, 0.182 USD                                                | `2aef9d4d…`, equal to `pin-1`; none, as at `pin-1`     |
| #42          | `99152a7..615d63e` | `APPROVE` 0/0/0, 0.108 USD (`pin-1`)                                                                                                  | `APPROVE` 0/0/0, 0.062 USD                                                | `7280fb4a…`, equal to `pin-1`; none, as at `pin-1`     |
| #43          | `99152a7..a6937da` | `APPROVE` 0/0/0, 0.117 USD (`pin-1`)                                                                                                  | `APPROVE` 0/0/0, 0.222 USD                                                | `deec011e…`, equal to `pin-1`; none, as at `pin-1`     |
| #44          | `42b5058..619e9cf` | `APPROVE` 0/0/0, 0.884 USD (`pin-2`, upper)                                                                                           | `APPROVE` 0/0/0, 0.297 USD by reported usage (0.568 upper)                | `dd74c616…`, equal to `pin-2`; none, as at `pin-2`     |
| #45          | `42b5058..d51a401` | `APPROVE` 0/0/0, 0.142 USD (`pin-2`)                                                                                                  | `APPROVE` 0/0/0, 0.070 USD                                                | `a3a2d51e…`, equal to `pin-2`; none, as at `pin-2`     |

All six replays gave the recorded verdict and the recorded number of findings per severity, with
the recorded view hash and no omissions. The records of each replay, from its `result.json` (one
attempt each, channel `openai-agents-api`, outcome `completed`), and, where a temporary record of
each budget check ran in the tool clone (removed afterwards, clone clean), the spend by reported
usage and the bound checked before the last response:

| Pull request | Input tokens | Output tokens | `result.json` (USD) | Responses | Spend (USD) | Bound (USD) | Bound / spend | View hash (SHA-256)                                                | Request hash (SHA-256)                                             |
| ------------ | ------------ | ------------- | ------------------- | --------- | ----------- | ----------- | ------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| #35, run 1   | 712,494      | 8,170         | 0.798252 (upper)    | –         | –           | not traced  | –             | `6ff95f474a5ae3dd41c37cbbcc1acc78d31d7d796936bce77fd512fbe73b4549` | `bc085548ae70b1a3203fa88b6c5f33b3266298d660c16a48f81b956777649a11` |
| #35, run 2   | 1,282,131    | 8,983         | 0.980829 (upper)    | 22        | 0.512885    | 1.423       | 2.8           | `6ff95f474a5ae3dd41c37cbbcc1acc78d31d7d796936bce77fd512fbe73b4549` | `bc085548ae70b1a3203fa88b6c5f33b3266298d660c16a48f81b956777649a11` |
| #41          | 226,399      | 4,338         | 0.181545            | –         | 0.181545    | not traced  | –             | `2aef9d4dd103389c656f29b4890171c1132656e74ff5d65d1c663c528d403a0b` | `8496abf59fa89c07210b54c5297d8cb0b79ea9f6e53a7e862453bfc43969f7a0` |
| #42          | 52,851       | 1,200         | 0.062019            | 6         | 0.062022    | 0.471       | 7.6           | `7280fb4a8b78639ce6124e5d50404980072a463d3ad55c9f8d817ad0f2e4c18a` | `f1dbeaf54ffbb05a691ea17cac9bbee1f58d0d7a3db2b021613edb9a1e9598ed` |
| #43          | 163,061      | 1,279         | 0.222080            | 5         | 0.222082    | 0.924       | 4.2           | `deec011e01d4ab4e528d451f0fa29672a2252dae0e999d4dd13e67e9406945eb` | `d9b9cafcdbb20175622f40bc7c933bc5bd0be8349c198d68bf928d2fe6059b09` |
| #44          | 463,321      | 5,204         | 0.567529 (upper)    | 12        | 0.296780    | 0.982       | 3.3           | `dd74c616dbe98132178f689c61d766141fda529af96006b53dcf5da4e743f53c` | `31bb9c7b434502cbec2c15a7a095c8eff89f797615a50cdd5d8bfd20998a9737` |
| #45          | 45,951       | 2,052         | 0.070187            | 5         | 0.070188    | 0.464       | 6.6           | `a3a2d51e3aefe8449dedfd8115e4bccaf121eda5520bdcd03ffa4cd4df2f820d` | `78c6c2374ce47f286c2ed3c12f7a2d703b47c09233f3e323e183d8eb0b829aa1` |

The recorded results name the same view and request hashes in full; for each traced replay the
provider's input count equalled the input tokens it reported, response by response. The
differences, explained:

- #35: the external tool's round found two majors in the code-mode check of the Codex read
  profile, a script that names both canary paths but reads one, and an escaped identifier that
  reaches another tool unseen. The run through the router of #44 and the first run here reported
  the second one only; the second run here, with the record of each budget check, reported both.
  The reviewer read different amounts in the two runs (712,494 against 1,282,131 input tokens);
  the verdict and the class of the blocking findings stayed the same.
- Cost: the bound per response replaces the old bound, which reserved every response at its whole
  context. Where an attempt's summed input passes 272,000 tokens (#35, #44), `result.json` prices
  the whole sum at the long-context rates (method `upper`), although every single request stayed
  below the threshold; the spend by reported usage is the real cost. #43 read more context than at
  `pin-1` (163,061 against 90,583 input tokens) and cost more; the other replays cost less.
- The bound over spend is highest for the smallest reviews, since every check reserves 32,000
  output tokens for the next response; in absolute terms the largest bound was 1.423 USD (#35).

**Job ceiling.** The largest bound measured at `5147bf1` was 1.423 USD, before the last of 22
responses of #35, the largest pair (spend 0.513 USD; its largest request had 124,269 input tokens).
One response's worst case is at most 1.68 USD while its request stays below 272,000 input tokens,
and at least 3.20 USD from there (9.70 USD at the model's largest input). On the owner's decision
the ceiling is 5 USD, 3.5 times the largest measured bound; every traced replay above stayed below
1.5 USD of bound and would have finished under it. Under it every review whose requests stay below 272,000
input tokens, more than twice the largest request of #35, finishes as long as it has spent less
than 3.3 USD, six times the spend of #35. A review with a larger request stops once its spend
passes about 1.8 USD, and its merge waits as described in the stage plan.

## Raising the pin to `pin-4`

`pin-4` names `8a91793`, the commit of `main` at which the observer phase was accepted (#46 to #52
on top of `pin-3`). `pin-3` (`5147bf1`) stays the last good revision. With the raise the observer
enters the stage plan at `observing` and the configuration moves to version 2; the router stays
`required` with the same values. The evidence below was taken at exactly `8a91793`, in a tool clone
of its own; the review of this change ran from `pin-3`.

**What the router runs did not change.** Between the two pins the router, the supervisor, `core`,
`schema` and the starter are byte-equal:

```text
git diff --exit-code --stat 5147bf18ea3688f8014baf858b90b43f669e79e2 8a9179382aac08251454003b3f89e1f817b9410a -- packages/router/src packages/supervisor/src packages/core/src packages/schema scripts/pinned-review.ts
```

prints nothing and exits 0, and each path names the same Git object at both commits:

| Path                        | Object at `5147bf1` and `8a91793` |
| --------------------------- | --------------------------------- |
| `packages/router/src`       | `190c8a2f…`                       |
| `packages/supervisor/src`   | `814f3682…`                       |
| `packages/core/src`         | `570986db…`                       |
| `packages/schema`           | `ba6ce304…`                       |
| `scripts/pinned-review.ts`  | `3ea19332…`                       |
| `packages/cli/src/route.ts` | `a5bebed8…`                       |

`packages/pricing/src` only gained the valuation module (`valuation.ts` and its export in
`index.ts`); the catalogue and the cost functions the router uses are unchanged. The command line
gained `observe` (`cli.ts`, `observe.ts`) and a list option kind that `route` does not use
(`options.ts`); claim 7 (#52) shows the router's results unchanged with a healthy, absent and broken
observer. No protective function of the router changed, so the evidence is proportional: the suite,
the counter-tests of claims 5 and 19, and one replayed pair instead of five.

**Suite.** `pnpm check` at `8a91793` on the Windows host: 1,185 tests, 1,151 passed, 0 failed, 34
skipped (host proofs that need a named distribution or client), in 85 s. The clone stayed clean.
CI on `main` at the same commit passed all seven jobs
([run 47154361283](https://github.com/temrax/temrax/actions/runs/47154361283)).

**Counter-tests at `8a91793`.**

| Counter-test                                                                    | Result     |
| ------------------------------------------------------------------------------- | ---------- |
| `router/test/claim-5-gegenprobe.test.ts` (view and channels against the oracle) | 19 of 19   |
| `router/test/claim-5.test.ts`                                                   | 66 of 66   |
| `router/test/claim-19-oracle.test.ts` (independently written rows)              | 123 of 123 |
| `router/test/claim-19.test.ts`                                                  | 29 of 29   |

**Replay.** The final round of #51 (`6243685..4cc80e8`, recorded through `pin-3`) ran again through
the router at `8a91793`, with its recorded contract unchanged, the argument list the starter builds
for a Claude author with the Codex fallback, and this change's configuration (version 2) as
configuration folder; no other router job ran on the host.

| Item         | Recorded (`pin-3`)                                                 | Replay at `8a91793`      |
| ------------ | ------------------------------------------------------------------ | ------------------------ |
| Verdict      | `APPROVE` 0/0/0                                                    | `APPROVE` 0/0/0          |
| Tokens       | 24,505 input, 727 output                                           | 23,890 input, 684 output |
| Cost (USD)   | 0.030283                                                           | 0.029498                 |
| View hash    | `b24ee68e8e1d7de16f9fa01c202493f35d3a4d94e8c2d9e03f6a96e1d2654803` | equal                    |
| Request hash | `fae09e54372295b472b61fe0683a0863567d5af69ca562f1cd0797d2b882b0b3` | equal                    |
| Omissions    | none                                                               | none                     |

One attempt on the OpenAI channel, `completed`, no switch to the Codex CLI. The clone stayed clean.

**The configuration in version 2.** The configuration loader of the `pin-3` and of the `pin-4`
clone, called as `temrax route` calls it (the file at a commit of this change, with the starter's
route override), reads this change's file: version 2, a router part equal to the file's, and the
observation section as set. The starter's pin and role checks accept it for both authors. The loader
of `pin-2` refuses it (`unsupported_version`), as described in
[the observer in own use](#the-observer-in-own-use).

## Raising the pin to `pin-5`

`pin-5` names `2e76ef9`, the commit of `main` at which the slots phase was accepted (#54 to #58 on
top of `pin-4`). `pin-4` (`8a91793`) stays the last good revision. With the raise, slots enter the
stage plan at `observing`, the configuration moves to version 3, and the starter takes the review
slot; the router stays `required` with the same values. The evidence below was taken at exactly
`2e76ef9`, in a tool clone of its own; the review of this change ran from `pin-4`.

**What the router runs.** Between the two pins,

```text
git diff --stat 8a9179382aac08251454003b3f89e1f817b9410a 2e76ef9aab6e3842b30cdc98883d9612b372672a -- packages/router/src packages/supervisor/src packages/core/src packages/schema scripts/pinned-review.ts
```

lists the router and the starter as unchanged and, beside them, only:

- in `packages/core/src`: the version-3 branch of the configuration loader (`config.ts`), the new
  module `execution.ts`, and in `observation.ts` one condition (the observation section applies to
  every version but 1) with its comment;
- in `packages/schema`: the version-3 schema with its reader (`src/config.ts`,
  `src/config-types.ts`), the new slot-state record (`slot-state-v1.schema.json`,
  `src/slot-state.ts`, `src/slot-state-types.ts`), the package exports, the README and tests;
- in `packages/supervisor/src`: the new module `host.ts`; no existing file changed.

| Path                        | Object at `8a91793` | Object at `2e76ef9`                       |
| --------------------------- | ------------------- | ----------------------------------------- |
| `packages/router/src`       | `190c8a2f…`         | equal                                     |
| `scripts/pinned-review.ts`  | `3ea19332…`         | equal                                     |
| `packages/pricing/src`      | `41e2317f…`         | equal                                     |
| `packages/supervisor/src`   | `814f3682…`         | `7464948f…`, `host.ts` added              |
| `packages/core/src`         | `570986db…`         | `6a262aa8…`                               |
| `packages/schema`           | `ba6ce304…`         | `b358221e…`                               |
| `packages/cli/src/route.ts` | `a5bebed8…`         | `e415f4ed…`, two fields renamed, as below |

The router's code imports none of the new modules. Outside the listed paths, `temrax route`
changed only in names and text: `route.ts` and `providers.ts` name the supervisor's job directories
`gitJobDirectory` and `nativeJobDirectory`, with the same paths as before (`places.ts`); the option
parser no longer repeats the name of an unknown option; the command table gains `slot` (phase P3).
No protective function of the router changed, and versions 1 and 2 of the configuration resolve as
before, so the evidence is proportional: the suite, the configuration counter-tests, the
counter-tests of claims 5, 19 and 9, and two replayed pairs instead of five.

**Suite.** `pnpm check` at `2e76ef9` on the Windows host: 1,357 tests, 1,322 passed, 0 failed, 35
skipped (host proofs that need a named distribution or client), in 96 s. The clone stayed clean.
CI on `main` at the same commit passed all eight jobs
([run 47214466539](https://github.com/temrax/temrax/actions/runs/47214466539)), the POSIX
counter-test of claim 9 (`supervisor/test/streaming-oracle.test.ts`) among them.

**Counter-tests at `2e76ef9`.**

| Counter-test                                                                                 | Result                  |
| -------------------------------------------------------------------------------------------- | ----------------------- |
| `core/test/slot-contracts-oracle.test.ts` (configuration versions 1 to 3 against its oracle) | 5 of 5                  |
| `core/test/config.test.ts` (precedence and boundary oracle)                                  | 25 of 25                |
| `core/test/observation-oracle.test.ts`                                                       | 4 of 4                  |
| `schema/test/config.test.ts`, `config-v2.test.ts`, `config-v3.test.ts`                       | 11, 7 and 9 of the same |
| `router/test/claim-5-gegenprobe.test.ts` (view and channels against the oracle)              | 19 of 19                |
| `router/test/claim-5.test.ts`                                                                | 66 of 66                |
| `router/test/claim-19-oracle.test.ts` (independently written rows)                           | 123 of 123              |
| `router/test/claim-19.test.ts`                                                               | 29 of 29                |
| claim 9 on Windows: `scripts/windows-proof/adapter.ts` (nine OS-observed cases)              | 9 of 9                  |

**Replays.** Two recorded rounds ran again through the router at `2e76ef9`, each with its recorded
contract unchanged (request hash equal to the recorded one), the argument list the starter builds
for a Claude author with the Codex fallback, and this change's configuration (version 3) as
configuration folder: the final round of #58, the newest pinned round (recorded through `pin-4`),
and the round of #35 that stopped at `pin-2` (the largest pair, recorded through `pin-3`). No
other router job ran on the host. One attempt each on the OpenAI channel, `gpt-6.1-sol`, `xhigh`,
`completed`, no switch to the Codex CLI. The clone stayed clean.

| Item         | #58, final round (`ca52d67..c7a3d94`) | #35 (`7957e2a..3d4c75e`)                                                      |
| ------------ | ------------------------------------- | ----------------------------------------------------------------------------- |
| Recorded     | `APPROVE` 0/0/0, 0.190 USD (`pin-4`)  | `REQUEST_CHANGES` 0/1/0 and 0/2/0 in two runs at `pin-3`, 0.798 and 0.981 USD |
| Replay       | `APPROVE` 0/0/0, 0.170 USD            | `REQUEST_CHANGES` 0/1/0, 0.932 USD (upper)                                    |
| Tokens       | 114,445 input, 3,015 output           | 856,646 input, 10,000 output                                                  |
| View hash    | `62105368…`, equal                    | `6ff95f47…`, equal                                                            |
| Request hash | `8c3fe3a0…`, equal                    | `bc085548…`, equal                                                            |
| Omissions    | none, as recorded                     | none, as recorded                                                             |

The #35 finding is one of the two recorded majors: a canary script that names both canary paths but
reads one is counted as two refused reads. The verdict and the class of the blocking finding are
the recorded ones; as at `pin-3`, the reviewer reads different amounts in different runs.

**The configuration in version 3.** The configuration loader of the `pin-5` clone, called as
`temrax route` calls it (the file at a commit of this change, with the starter's route override),
reads this change's file: version 3, a router part, models and observation section equal to the
file's, and the execution settings as set. The starter's pin, role and slot-stage checks accept it
for both authors. The loaders of `pin-4` and `pin-3` refuse it (`unsupported_version`), as
described in [slots in own use](#slots-in-own-use).

**The starter's slot.** `scripts/test/pinned-review.test.ts` runs the real starter in processes of
its own against invented repositories, with the slot code of this workspace in an invented tool
clone: a second starter waits in the queue until the first review ended, then runs, and both free
the slot; an unreadable slot state, a hold no path can end and a passed acquisition deadline each
let the review run without a slot, with the reason in `starter.json`; a tool clone without slot code
and a stage plan without slots leave the review as it was; a stage plan with slots `required` is
refused. The settings come from the base: a candidate that names another state folder and two
slots changes nothing.

## Raising the pin to `pin-6`

`pin-6` names `9377a89`, the commit of `main` that follows the accepted verification phase (accepted
at `ce9dda7`) by one change: [#94](https://github.com/temrax/temrax/pull/94) added the field
`evidence.verify.stateDir`, which the installation must hold before verify enters own use. The
accepted state `ce9dda7` does not read that field; `pin-5` (`2e76ef9`) stays the last good revision
of the pinned router before it. With the raise, verification enters the stage plan at `observing`,
the repository configuration moves to version 4 with the `evidence` section, and the report folder
`.temrax/` is ignored; the router stays `required` with the same values. The evidence below was
taken at exactly `9377a89`, in a tool clone of its own; the review of this change ran from `pin-5`.

**What the router runs.** Between the two pins,

```text
git diff --stat 2e76ef9aab6e3842b30cdc98883d9612b372672a 9377a89a81a1631dee98eaeb086c75f0f8849c6d -- packages/router/src packages/supervisor/src packages/core/src packages/schema scripts/pinned-review.ts
```

lists the router unchanged and, beside it:

- in `packages/supervisor/src`: the helper work of M4.13 (diagnostics) and M4.14 (one versioned
  helper per user and platform, reused): the new modules `artifact.ts` and `helper.ts`, and changes
  to `host.ts`, `execution.ts`, `io.ts`, `public-execution.ts`, `posix/` and `windows/` (the new
  `policy.ts`). `temrax route` runs its Git reads and its native launcher through this code, so it
  is the part of the run path that is more than an addition;
- in `packages/core/src`: the version-4 branch of the configuration loader (`config.ts`), the
  execution settings read from version 3 and above and the new `verifyExecutionSettings`
  (`execution.ts`), and the new modules `evidence.ts`, `ci.ts`, `project-files.ts` and
  `workspaces.ts`, which the router does not import;
- in `packages/schema`: the version-4 schema and its reader and the verify, stack-protocol and CI
  records;
- in `scripts/pinned-review.ts`: the slot step of [#59](https://github.com/temrax/temrax/pull/59),
  merged after the commit of `pin-5` and in use since then; the starter runs from the checkout of
  `main`, not from the clone, and nothing changed in it since.

| Path                        | Object at `2e76ef9` | Object at `9377a89` |
| --------------------------- | ------------------- | ------------------- |
| `packages/router/src`       | `190c8a2f…`         | equal               |
| `packages/pricing/src`      | `41e2317f…`         | equal               |
| `packages/cli/src/route.ts` | `e415f4ed…`         | equal               |
| `packages/supervisor/src`   | `7464948f…`         | `6edede5a…`         |
| `packages/core/src`         | `6a262aa8…`         | `ab72a1cd…`         |
| `packages/schema`           | `b358221e…`         | `1767366c…`         |
| `packages/slots/src`        | `9f6c24b8…`         | `016a9235…`         |

The router imports the configuration loader and the supervisor's execution module, so both changes
reach a review. The evidence is therefore the whole path: the suite, the configuration and claim
counter-tests, and the five-pair replay instead of two.

**Suite.** Run on `main` at `9377a89`: [run 47576953784](https://github.com/temrax/temrax/actions/runs/47576953784)
passed all jobs, on Linux and on Windows Server, including the claim 9 counter-tests (the POSIX
streaming oracle and the nine OS-observed cases of `scripts/windows-proof/adapter.ts`). The full
suite was not run on the author's Windows host: every test with a helper store of its own builds an
unsigned helper there, and Smart App Control blocks each one, one pop-up per block, until signed
prebuilt helpers ship ([record 0017](../architecture/adr/0017-platform-scope-and-installation.md)). This is an
architect decision for this change, recorded in the pull request. The counter-tests below that need
no helper ran on the host.

**Counter-tests at `9377a89`, each file alone.**

| Counter-test                                                                    | Result      |
| ------------------------------------------------------------------------------- | ----------- |
| `core/test/slot-contracts-oracle.test.ts` (versions against its oracle)         | 5 of 5      |
| `core/test/config.test.ts` (precedence and boundary oracle)                     | 25 of 25    |
| `core/test/observation-oracle.test.ts`                                          | 4 of 4      |
| `schema/test/config.test.ts`, `config-v2`, `config-v3`, `config-v4`             | 11, 7, 9, 8 |
| `router/test/claim-5-gegenprobe.test.ts` (view and channels against the oracle) | 19 of 19    |
| `router/test/claim-5.test.ts`                                                   | 66 of 66    |
| `router/test/claim-19-oracle.test.ts` (independently written rows)              | 123 of 123  |
| `router/test/claim-19.test.ts`                                                  | 29 of 29    |
| claim 9: the POSIX streaming oracle and the Windows adapter cases               | CI, above   |

**Replays.** The final round of each of the five pull requests #41 to #45 ran again through the
router of a clone at `9377a89`, each with its recorded contract unchanged, the argument list the
starter builds for a Claude author with the Codex fallback, and this change's configuration
(version 4) as configuration folder. No other router job ran on the host. One attempt each on the
OpenAI channel, `gpt-6.1-sol`, `xhigh`, `completed`, no switch to the Codex CLI. The clone stayed
clean, and the first run built the helper once (no Code Integrity block).

| Pair                   | Recorded (pin of its time)   | Replay                | Tokens in / out | Cost (USD)  |
| ---------------------- | ---------------------------- | --------------------- | --------------- | ----------- |
| #41 `91125c5..b244fe8` | `APPROVE` 0/0/0, 0.273       | `APPROVE` 0/0/0, 73 s | 140,674 / 3,790 | 0.166       |
| #42 `99152a7..615d63e` | `APPROVE` 0/0/0, 0.108       | `APPROVE` 0/0/0, 20 s | 27,232 / 804    | 0.037       |
| #43 `99152a7..a6937da` | `APPROVE` 0/0/0, 0.117       | `APPROVE` 0/0/0, 28 s | 154,138 / 1,354 | 0.218       |
| #44 `42b5058..619e9cf` | `APPROVE` 0/0/0, 0.884 upper | `APPROVE` 0/0/0, 93 s | 468,269 / 4,644 | 0.542 upper |
| #45 `42b5058..d51a401` | `APPROVE` 0/0/0, 0.142       | `APPROVE` 0/0/0, 41 s | 26,804 / 2,165  | 0.059       |

For all five pairs the view hash, the request hash and the diff hash equal the recorded ones, and
the omissions are none, as recorded. The five replays cost 1.02 USD.

**A verify run does not wait for a pinned review.** Two real `temrax verify run` calls of this
change's head ran through the `pin-6` clone with the version 4 file at their base, each while a load
slot of the review folder `pinned-review` was held: in the first by the pinned review of this
change (held for 141 s), in the second by a stand-in holder (about 330 s), behind which a starter check
queued and waited 319 s, which shows the folder was held. The second run took its own slot in the
folder `verify` eight seconds after it started, with the other folder held and no queue; the
first run's format and type-check obligations passed while the review held its slot. Neither run
gives a verdict for the pull request. The first ended `blocked` (`stale_plan`, `tree_changed`),
because the checkout was edited while it ran, which verify refuses as it should. The second was stopped
after 31 minutes: on that host Smart App Control blocks the tests' freshly built helpers and the
run only waits out their timeouts (see [verify in own use](#verify-in-own-use)).

**The configuration in version 4.** The configuration loader of the `pin-6` clone, called as
`temrax route` calls it (the file at a commit of this change, with the starter's route override),
reads this change's file: version 4, a router part, models and observation section equal to the
file's, the execution settings of version 3 unchanged (`pinned-review`), and the evidence section as
set, with `verify` in the folder `verify`. The starter's pin, role and slot-stage checks accept it
for both authors, and the slot code it loads from the `pin-6` clone reads the file and names the
review folder `pinned-review`. The loader of `pin-5` refuses it (`unsupported_version`): a review
started from `pin-5` against a base with this file would stop at the router. The review of this
change itself is not affected, since its base is the version 3 file of `main`; the first base with
the version 4 file is read by `pin-6`.

## Raising the pin to `pin-7`

`pin-7` names `40cc4a3`, the commit of `main` that merged the Python keeper of the Windows
supervisor ([pull request 111](https://github.com/temrax/temrax/pull/111)). `pin-6` (`9377a89`) stays the last
good revision before it. Two things change for a pinned review:

- **The keeper.** `pin-6` builds a C# `keeper.exe` on first use, which Smart App Control blocks on
  a Windows host that enforces it. From `pin-7` the Windows supervisor runs `keeper.py` on the
  pinned, signed CPython runtime of the platform package `@temrax/keeper-win32-x64`; the clone
  procedure ([the pin](#the-pin)) installs that runtime once, and nothing is compiled.
- **The Codex read channel.** `pin-6` qualifies the Codex CLI only through a probe at effort `low`.
  `pin-7` has the exact grammar audit of the probe's script with its record (`--probe-record`,
  M4.27a), the read profiles `strict` (the default) and `non-strict`, and a remembered
  qualification that holds for `router.qualificationMaxAgeDays` days, 7 by default (M4.27b), so the
  OpenAI reviewer's subscription fallback runs at the configured effort.

**What the router runs.** Between the two pins,

```text
git diff --stat 9377a89a81a1631dee98eaeb086c75f0f8849c6d 40cc4a3403a268df7dce342ce30b7520506b5639 -- packages/router/src packages/supervisor/src packages/core/src packages/schema packages/cli/src/route.ts scripts/pinned-review.ts
```

lists the following. The starter `scripts/pinned-review.ts` is not among them: it runs from the
checkout of `main`, and this change is where it moves.

- in `packages/router/src`: the exact script audit of the Codex probe (`launchers/script-audit.ts`
  and `launchers/evidence.ts`), the Codex adapter's read confinement and the types for both;
- in `packages/cli/src` (`route.ts`, with `probe.ts` and `qualification.ts` beside it): the option
  `--probe-record`, the read confinement `--read-confinement` and the configuration's
  `router.readConfinement`, the remembered qualification, and output files that are checked before
  the job starts;
- in `packages/supervisor/src`: the Windows keeper. `windows/keeper.ts` and `win32.ts` are gone,
  `compiler.ts` became `folders.ts`; `windows/provision.ts` and `windows/runtime-pin.ts` take their place, with changes to
  `artifact.ts` and `host.ts`. `temrax route` runs its Git reads and its native launcher through this
  code, so it is the part of the run path that is more than an addition;
- in `packages/core/src` and `packages/schema`: configuration version 4 gains the optional router
  fields `readConfinement` and `qualificationMaxAgeDays` (absent means `strict` and 7 days; no
  version fills them in, and the per-run layer may set `readConfinement`).

| Path                        | Object at `9377a89` | Object at `40cc4a3` |
| --------------------------- | ------------------- | ------------------- |
| `packages/router/src`       | `190c8a2f…`         | `8733ff55…`         |
| `packages/pricing/src`      | `41e2317f…`         | equal               |
| `packages/cli/src/route.ts` | `e415f4ed…`         | `8e2e86eb…`         |
| `packages/supervisor/src`   | `6edede5a…`         | `9debd35e…`         |
| `packages/core/src`         | `ab72a1cd…`         | `0a5360ea…`         |
| `packages/schema`           | `1767366c…`         | `13143de0…`         |
| `packages/slots/src`        | `016a9235…`         | equal               |

**Configuration.** It stays at version 4, unchanged. The loader of the `pin-7` clone reads versions 1
to 4 and the file of this repository: the starter loads it from the clone for the slot step, and
`temrax route` reads it from the base commit. The new fields are absent here, so a pinned review
runs at the read confinement `strict` and a qualification valid for 7 days.

**Suite.** CI of this change and of `main` at `40cc4a3` ran the suite on Linux and on Windows
Server, where the hosted Windows jobs install the runtime ([pull request 109](https://github.com/temrax/temrax/pull/109)).
It was not run on the author's Windows host.

**A pinned review through the new clone.** On the host, from a clone of its own made by the
procedure above (`pin-7`, detached at `40cc4a3`, clean after the runtime install), `temrax route` ran
one real review for a Claude author with the Codex CLI as OpenAI reviewer, as the starter builds
it: role `review-of-claude`, `--probe-record`, the Codex CLI on the native launcher with its home
below the user's home, and `--route subscription-only`, on which the Codex CLI is the reviewer. The pair was `9377a89..dd662c5` (a tests-only change from `main`), the contract the router's
answer format and a threat model with both boundaries.

- exit 0, 159 s, `finished`, `VERDICT: APPROVE`, no finding;
- one attempt, `codex-cli`, `gpt-6.1-sol` at `xhigh` (the configured effort), `completed`, 485,770
  tokens in and 5,345 out, 0.87 USD at the catalog's API rates, paid 0 (subscription);
- one probe, `codex-cli` on the subscription at `xhigh`, `passed`, qualification `remembered`, in a
  probe record with the read confinement `strict`;
- the supervised work ran on the Python keeper from the user's helper store (variant
  `win32-x64-python`); the host's Code Integrity log held no block (event 3077) during the run, and
  the clone stayed clean.

**The starter.** `--probe-record` is new in its argument list, and a Windows clone without the keeper
runtime is refused (`keeper_runtime_missing`) before a slot or a model call, so `--check` names it.
The tests assert both. A starter run needs the pin record of its base, so `--check` against the
`pin-7` clone is run after the merge and the tag, and its result stands in the pull request.

**Back to `pin-6`.** Three things change together, in one rule pull request: the pin record, the
starter without `--probe-record` (the `pin-6` router has no such option and refuses it), and the
clone `pin-6`, which exists. The configuration needs no change: `pin-6` reads versions 1 to 4, and
neither new field is set. The return gives up what this raise gave: `pin-6` builds the C# keeper
(the Windows host that enforces Smart App Control blocks it) and qualifies the Codex CLI only at
effort `low`.

## Raising the pin to `pin-8`

`pin-8` names `9720682`, the commit of `main` that merged the queue entry read by its ID
([pull request 153](https://github.com/temrax/temrax/pull/153)). It holds the review starter on the
review path ([pull request 152](https://github.com/temrax/temrax/pull/152)), `vcs-github` and the
launcher of the own gate ([pull request 149](https://github.com/temrax/temrax/pull/149)), and every
part of M5 before them. `pin-7` (`40cc4a3`) stays the last good revision before it. With `pin-8`
review and gate take part in Temrax's own work at stage `observing`: they record and never block. Nothing becomes `required`.

The tool of `pin-8` adds `temrax review status|run --vcs github`, `temrax gate --vcs github`,
`temrax gate accept` and the contract store; `pin-7` has none of them, so the stage plan may name
`review` and `gate` only from this pin on.

**Configuration version 5.** [`temrax.config.json`](../../temrax.config.json) is version 4
unchanged (the router's `assignments` and `models`, which the starter reads, included) plus:

| Field                                                      | Value                         | Meaning                                                                                    |
| ---------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `operation.mode`                                           | `single-user`                 | one seat; every effect level may stay `observing`                                          |
| `review.familyPolicy`                                      | `other-family` for every role | each role takes a reviewer of another family than every author                             |
| `review.required`                                          | `review` on the paths below   | the configuration part of the gate's required set                                          |
| `review.rounds`, `review.shortCheck`                       | `2`, `true`                   | one review and at most one narrow round over the fixes                                     |
| `review.fixLevels`                                         | `blocker`, `major`            | minors are listed, not fixed                                                               |
| `mergeGovernance.approvers`                                | `temrax-approver`             | the one account that accepts surfaces and authorizes a narrowing contract revision (below) |
| `mergeGovernance.verdict.effectLevel`, `.gate.effectLevel` | `observing`                   | the verdict and the gate record their outcome; it binds nothing                            |
| `evidence.git.contractRef`                                 | `refs/temrax/contracts`       | the contract store ([contract heads](contract-heads.md))                                   |

**The approver.** The list names one account, `temrax-approver`: a dedicated machine account of the
owner's (owner decision 2026-12-10), no member of the organization, whose credentials never sit
where agents work. It is the account a narrowing contract revision names as its authorizer and the
account that accepts surfaces. The architect writes a revision with that authorizer only on the
owner's word; in single-user mode that stays a text rule ([contract heads](contract-heads.md),
"Limits"). Revision 1 of a package and every revision that only adds stay authorized by the
architect role. While review and gate observe, neither binds anything.

`review.familyMode` (`cross-family`), `review.acceptNonStrict` (`false`) and `review.second` (role
`second-review`, no tag) keep their defaults: a second review runs only when the maintainer asks for
one.

**The lean classes as path prefixes.** The start text's classes map onto `review.required` as
follows. Product code is, for every package that is not private, its `src/` folder, its
`package.json` and the files it ships beside them (the schemas of `schema`, the catalog of
`pricing`, `keeper.py`, `check-storage.js`). The tooling that enforces the rules is the review
starter, the gate launcher, the checked command and the contract head writer in
`scripts/`, the hooks without their tests, the CI workflow with `scripts/ci/` and the repository
settings record, and the client settings. M0.G1 removed the shell guard from both clients.
`review.required` still covers both settings files and `scripts/checked-gh.ts`, which checks
public texts before posting them to GitHub. Since M7.4d the list also includes the
queue gate's wrapper (`scripts/queue-gate/`) with its required workflow and its shadow, the
enforcing paths of [the queue gate](../design/queue-gate.md#the-enforcing-paths-behind-ci-gate);
the shadow's path is listed whether or not a shadow exists. Tests, docs, other scripts and the
private packages (`bench`, `suite-format`) have no entry. A test keeps the list equal to the
workspace's packages. What the prefixes cannot express:

- **The author.** The required set names one role per path class and does not look at the authors.
  It names the neutral role `review`, which the starter passes for every author and whose family
  policy leaves each author a reviewer of the other family
  ([the neutral review role](#the-neutral-review-role)).
- **The class.** Rounds, the narrow round and the counter-test differ between product code and
  protective functions; `review.rounds` is one value for every path. The narrow round is allowed for
  all and the counter-test stays a text rule.
- **Exclusions.** A prefix covers everything below it, so a test inside a covered folder is covered
  too; this repository keeps tests in `test/` folders, which no prefix covers.
- **Rule paths.** That a rule path changes only in a rule or tool pull request stays a text rule.

**The clone.** `pin-8` gets a tool clone of its own, next to the earlier ones, by the unchanged
procedure of [the pin](#the-pin): a detached clone at `9720682`, `pnpm install --frozen-lockfile`
and, on Windows, `node scripts/keeper-runtime.ts install`.

### A pinned review from `pin-8`

The stage plan at a base that contains this change has a `review` record at `observing`, so the
starter takes the review path and runs `temrax review run --vcs github` of the `pin-8` clone. Every
pinned review then needs:

- `--pull-request <number>` and `--author-model <model>` (else `review_input_missing`); the pull
  request is pushed, since the review reads it from GitHub;
- `--repository` naming the records repository of the own gate, the main folder, which holds the
  platform's base tip and the pull request's head: fetch first;
- `--tool` naming the `pin-8` clone.

The verdict and its report are written into the records repository (`refs/temrax/verdicts` and
`refs/temrax/reports/<number>`); nothing is written to GitHub. When `main` changed a path of the
reviewed pair's view since the merge base, the review refuses `base_moved_in_view` before any job:
merge `main` first. Nothing falls back to route. A review whose base predates this change keeps the
route path and the `pin-7` clone. `--check` runs `temrax review status` with the same target, without
a model call. The review path writes no probe record yet.

### The own gate at `observing`

From the merge of this change on, `checked-gh.ts pr submit` refuses every pull request while the
stage plan at the tip of the base branch names the gate, whatever the pull request's own base. The
entrance is the launcher, from the main folder:

```text
node scripts/pinned-gate.ts --pull-request <number> --expected-head <full commit>
     --repository <records repository> --contract <head file> --green <digest>
     --tool <pin-8 clone>
```

It checks the platform's base tip, its own files against the base, the pin and the gate's stage, runs
the submit's checks and admission, then the pinned `temrax gate --vcs github` on the merge commit of
the base tip and the head, records the gate's line and exit, and enqueues the expected head. The
gate's decision never decides the enqueue at `observing`; the launcher's exit is the submit's.

- `--contract` is the package's stored head file ([contract heads](contract-heads.md)).
- `--green` is the digest of the green record of the package's verify run. Where a package has no
  verify run, the placeholder `0000000000000000000000000000000000000000000000000000000000000000`
  stands in: it names no green record, and the gate must judge it `verify_missing`. The placeholder
  is allowed until the green record is bound to the pull request mechanically.

Until a package has an authorized version-2 head and a green record, the gate decides `blocked`
(`contract_unknown` or `contract_unauthorized`, `verify_missing`, `verify_observing`); that is the
expected decision at this stage and proves nothing about the change.

**What does not hold here yet.** Claim 1, that only a delivery the gate opened lands on `main`, does
not hold in Temrax's own use: the gate observes and the queue merges whatever it decided; the
operator names the contract and the green record; who writes a contract revision and who accepts is
a text rule. The gate inside the queue run is a later
step.

### The way back

Returning to `pin-7` is one rule pull request that changes three things together: the pin record
back to `pin-7`, the configuration back to the version-4 file of `9720682`, and the `review` and
`gate` stage records removed. The loader of `pin-7` reads versions 1 to 4 only, so it must never meet
a version-5 file (as for `pin-5`, see [back to `pin-5`](#verify-in-own-use)). It does not: the
pull request of the return has a `pin-8` base, so its review runs through the `pin-8` clone and its
submit through the launcher, whose gate only observes. Once it has merged, the base names `pin-7`,
version 4 and no review or gate record: the starter takes the route path and `pr submit` works again.

**When the gate blocks its own repair.** The launcher refuses before any write when the pin is
unknown (the tag moved or deleted, the clone missing, not at the pinned commit or not clean), when
its own files differ from the base's, or when the configuration at the base cannot be read; and
`pr submit` refuses while the base names the gate. Then no entrance an agent may use submits the
return. Three things avoid it: the return is taken while `pin-8` still runs, since the observing gate
never blocks; a damaged clone is cloned again by the procedure, which needs no pull request; and if
the launcher still refuses, the owner adds the pull request to the merge queue on the platform
(emergency path, on the owner's word, recorded in the pull request). The review of such a return
runs through `pin-8`, the pin of its base; when that cannot run, the external review tool reviews it
on the owner's word, as for any return to a preceding pin.

**Practised once.** On a throwaway branch that was never pushed, one commit on the head of this
change set the pin record and the configuration back to their files at `9720682` (`pin-7`,
version 4, no `review` or `gate` record). A local clone whose `origin/main` named that commit stood
in for the merged return, and the starter of that commit ran `--check` for a Claude author against
the `pin-7` clone:

- the return: exit 0, path `route`, decision `reviewStage: null`, `schemaVersion: 4`, the review
  slot held and released;
- the twin that keeps the version-5 file with its `review` record: exit 3, `pin_without_review`,
  before any slot;
- the twin that keeps the version-5 file without the `review` and `gate` records: exit 0 on path
  `route`, but the slot step recorded `config_unreadable` with `unsupported_version`. The loader of
  `pin-7` cannot read version 5, and `temrax route` of that clone reads the same file at the base,
  so every review would stop before its job. `--check` does not show it as a refusal while slots
  observe: the configuration goes back in the same pull request as the pin.

### After the merge

[Pull request 154](https://github.com/temrax/temrax/pull/154) merged as `721edad`. Then, on the
author's Windows host:

- **The tag.** `pin-8` is an annotated tag on `9720682` (tag object `1fb1ea9`); `git ls-remote`
  at `origin` lists `refs/tags/pin-8` with that object and `refs/tags/pin-8^{}` with `9720682`.
- **The clone.** A detached clone at `pin-8` by the procedure of [the pin](#the-pin): clean after
  `pnpm install --frozen-lockfile` and the keeper runtime install (CPython 3.15.2, 39 files). The
  Code Integrity log held no block (event 3077) during the work.
- **The merged pull request is no target.** For a merged pull request the review command takes the
  first parent of its merge commit as the base, here `4978743` with configuration version 4, so
  `--check` against pull request 154 took the review path and the pinned `review status` refused
  `review_unconfigured`. That is the review path's rule (the configuration of the base), not a
  defect; the checks below ran against an open pull request on the new `main`.

- **The checks.** Against [pull request 156](https://github.com/temrax/temrax/pull/156) (base
  `721edad`, head `28512a6`), from the main folder as the records repository and with the `pin-8`
  clone, the starter's `--check` took the review path for both authors and exited 0: the pinned
  `review status` read the pull request from GitHub, found no record yet and planned round 1 over
  the two changed files. A Claude author (`--author-model claude-opus-5-5`) got role
  `review-of-claude`, a Codex author (`--author-model gpt-6.1-sol`) role `review-of-codex`; the
  review slot was held and released each time, and no model was called.
- **The first own gate run.** Pull request 156 was submitted through `scripts/pinned-gate.ts` with
  its package's stored contract head and the placeholder green digest; its gate decision is recorded
  in the pull request.

## The neutral review role

Until this change the starter passed the role of the author's family, so the required set had to
name one of the two roles: it named `review-of-claude`, and a Codex author's pull request showed
`assignment_missing`. From this change on the review path passes one role for every author.
[`temrax.config.json`](../../temrax.config.json) stays version 5 and gains:

| Field                 | Value                                         | Meaning                                                             |
| --------------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| `router.assignments`  | `review`: `openai-review`, `anthropic-review` | one role list with both reviewer profiles, in the order of `models` |
| `review.familyPolicy` | `review`: `other-family`                      | the review command skips every profile of an author's family        |
| `review.required`     | `review` on the same paths                    | the required set holds whoever wrote the change                     |

`review-of-claude` and `review-of-codex` stay with their policies: the route path of a base before
`pin-8` reads them, and so does the way back to `pin-7`. The pin stays `pin-8`. Its review command
already takes any role that has a family policy and a role list. Under `other-family` in the
cross-family mode, it leaves a Claude author `openai-review` (with the Codex CLI as its subscription
fallback, as before) and a Codex author `anthropic-review` through the Claude CLI.

The starter ([design](../design/review-starter.md#the-role)) passes `--role review` to `review run`
and `review status`. Its cross-family allow-list judges that role and no longer reads the author's
role on this path. It refuses a base whose `review` role has no `other-family` policy in the
cross-family mode (`review_role_unconfigured`), or leaves the author no profile, or one of a third
provider (`reviewer_not_allowed`). It never falls back to the author's role. The route path keeps
the author's role.

**Records under the old roles.** Verdicts written under `review-of-claude` or `review-of-codex`
before this change stay valid under their own role, but they do not satisfy the required `review`:

- the gate reports `assignment_missing` for such a pull request;
- `review run --role review` plans its round 1.

At `observing` that binds nothing, and no pull request is reviewed again for it. A count of the
gate's decisions before it binds takes only pull requests whose review base contains this change. A
pull request whose branch predates it merges `main` before its pinned review: the starter must equal
its copy at the base.

**Evidence, without a model call.**

- The review command's assignment over this configuration leaves each author the reviewer above,
  and without the policy it blocks `role_without_policy`. A test of the starter's role over the
  repository's file shows this; so did the same call against the modules of the `pin-8` clone before
  the pull request was ready.
- The starter's tests: each case with its twin, both review-path argument lists, and nothing
  started on a refusal.
- A counter-test with an oracle written independently from the design note, over the starter's
  role choice.

## Raising the pin to `pin-9`

`pin-9` names `7d48eca`, the commit of `main` that merged the queue run of `temrax gate`
([pull request 162](https://github.com/temrax/temrax/pull/162)). Its merge group run and the
`main-audit` run on it passed. Beyond `pin-8` it holds:

- `temrax gate records`, which writes the contract choice and checks the published record refs
  ([pull request 160](https://github.com/temrax/temrax/pull/160));
- the queue entry of a group commit in `vcs-github`
  ([pull request 159](https://github.com/temrax/temrax/pull/159));
- `temrax gate queue-run`, the gate's judgement of a group commit in the merge queue run, and one
  contract resolver for the local gate and the run: the approval store first, then the contract
  store ([pull request 162](https://github.com/temrax/temrax/pull/162)).

`pin-8` (`9720682`) stays the last good revision before it. The configuration stays version 5, and
review and gate stay `observing`.

**What changes with it.**

- **Publication.** The gate launcher publishes the records a queue run judges from before every
  enqueue, once the pinned commit holds `temrax gate records`
  ([published records](../design/published-records.md)). That starts with the first submit on a
  base that names `pin-9`. The first publication pushes the whole contract store and every verdict
  the records repository holds; the pre-push hook checks each.
- **The contract.** The local gate finds the package's head in the contract store when the approval
  store lacks it, so a stored, authorized head is no longer `contract_unknown`. Without a verify
  run, an own submit expects `would-block` with `verify_missing`, plus any review reason.
- **The tool.** Reviews and submits on a base that names `pin-9` use the `pin-9` clone. A review
  whose base predates this change keeps the `pin-8` clone.
- **The queue gate record.** The stage plan gains `queue-gate` at `observing`
  ([local and server responsibility](../design/queue-gate.md#local-and-server-responsibility)).
  Admission, `main-audit` and the wrapper read an absent record as `observing`, so the record
  changes no outcome; it is the record the raise sets `required`. The wrapper's version 1 still
  starts no gate (`pin_unsupported`); version 2, which starts `temrax gate queue-run` from the
  pinned tool, comes through the shadow.

**The tag before the pull request is ready.** The wrapper's would-run check reads the pin record of
the commit under test and names `pin_tag_mismatch` when the tag does not name the recorded commit
at `origin`, which makes its run red. It runs on the pull request stage and in the queue run. So the
annotated tag `pin-9` is pushed on `7d48eca` before this pull request is marked ready, and
`git ls-remote` shows `refs/tags/pin-9^{}` at that commit. Should the pull request not land, the tag
stays and names its commit, and another target would be `pin-10`. Every later pin is raised in the
same order ([the pin](#the-pin)).

**The clone.** `pin-9` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `7d48eca`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`.

### The way back to `pin-8`

Returning to `pin-8` is one rule pull request that sets the pin record back to `pin-8`
(`9720682`). The configuration stays version 5 and the `queue-gate` record stays: the loader of
`pin-8` reads both, since a stage component is an identifier. After the return:

- the launcher publishes nothing (`pin_unsupported` in its records line);
- the local gate reads the head from the approval store only, so `contract_unknown` returns;
- a wrapper that starts the gate reports `pin_unsupported`, which blocks nothing while the queue
  gate observes;
- the records already published stay readable at `origin`, since a pushed object cannot be
  recalled.

The return is reviewed through `pin-9`, the pin of its base, and submitted through the launcher,
whose gate only observes. When the launcher refuses, the owner adds it to the merge queue on the
platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

### After the merge of `pin-9`

[Pull request 163](https://github.com/temrax/temrax/pull/163) merged as `4ba17df`, with one parent
`7d48eca`. Then, on the author's Windows host:

- **The tag.** `pin-9` is an annotated tag on `7d48eca` (tag object `b79056e`), pushed before the
  pull request was marked ready. `git ls-remote` at `origin` lists `refs/tags/pin-9` with that
  object and `refs/tags/pin-9^{}` with `7d48eca`.
- **The order held.** The wrapper's pull request run at the final head and its queue run on the
  group commit named no would-run reason: the pin record's tag named its commit at `origin` in both.
  The queue run (48307382344) was green with the would-decision `would-block`: the subject was
  unbound (`source_unbound`, no ruleset entry yet) and the pin `pin_unsupported` (version 1 starts no
  gate). It read the new `queue-gate` record as `observing`.
- **The clone.** A detached clone at `pin-9` by the procedure of [the pin](#the-pin): clean after
  `pnpm install --frozen-lockfile` and the keeper runtime install (CPython 3.15.2, 39 files). The
  Code Integrity log held no block (event 3077) during the work.
- **The checks.** Against [pull request 164](https://github.com/temrax/temrax/pull/164) (base
  `4ba17df`), from the main folder as the records repository and with the `pin-9` clone, the
  starter's `--check` took the review path with the role `review` and exited 0, for a Claude author
  and for a Codex author. The review slot was held and released each time, and no model was called.

## The queue gate in the merge queue run

Since 2026-12-09 an organisation ruleset requires `.github/workflows/queue-gate.yml` on `main`,
without a commit (the branch pin); `.github/repository-settings.json` holds its read-back
([the queue gate](../design/queue-gate.md#binding-to-the-active-rule-entry)). The required file first
ran version 1 of the wrapper, which bound the subject. Version 2 introduced the pinned
`temrax gate queue-run` on each group commit and arrived as the shadow
([pull request 164](https://github.com/temrax/temrax/pull/164)). Version 3 introduced recovery
([pull request 185](https://github.com/temrax/temrax/pull/185)). Row M7.6d2 switches the same
path to [version 4](../design/queue-gate.md#the-wrapper-version-4-row-m76c). While the stage is
`observing`, the run reports the gate's would-decision in its summary and artifact. A failed
job or a reason from the would-run check still turns the run red.

**Pull requests after the ruleset entry.** A draft gets a skipped run of the required workflow, and
marking it ready starts none, so a ready pull request needs a new push (an empty commit will do)
before its submit. The submit waits for that run at the expected head and refuses without it.

## Raising the pin to `pin-10`

`pin-10` names `fffd65d`, the commit of `main` that merged the check that every deny path of a Codex
attempt exists ([pull request 175](https://github.com/temrax/temrax/pull/175)). Its merge group run
and the `main-audit` run on it passed. Beyond `pin-9` the pinned tool holds:

- the probe record of `temrax review run` (`--probe-record`), as `route` writes it
  ([pull request 168](https://github.com/temrax/temrax/pull/168));
- the queue run's names for a record whose validity is unknown, in closed fields (`views`)
  ([pull request 172](https://github.com/temrax/temrax/pull/172));
- the observer's reading of the delivery from the merge subject
  ([pull request 173](https://github.com/temrax/temrax/pull/173));
- the Linux keeper that keeps every captured byte under back-pressure
  ([pull request 174](https://github.com/temrax/temrax/pull/174));
- a job that creates its probe folders before any attempt and refuses a Codex attempt with a missing
  deny path (`deny_path_missing`) before the client starts
  ([pull request 175](https://github.com/temrax/temrax/pull/175)).

`pin-9` (`7d48eca`) stays the last good revision before it. The configuration stays version 5, and
review, gate and the queue gate stay `observing`. The verdict and decision records keep their
versions.

**What changes with it.**

- **The queue run reads the views.** The required wrapper starts `temrax gate queue-run` of the
  pinned tool on a Linux runner. The keeper of `pin-9` dropped the rest of a captured output once
  the channel to Node was full, so the view of a review record's pair (some 5 MB) ended
  `output-incomplete`. The run then judged the record `validity_unknown` where the launcher judged
  it (the comparison points from pull request 170 on). With `pin-10` the view arrives whole, so the
  run judges a review record as the launcher does. A view that still fails is named in `views` by
  its class; `output_incomplete` names a dropped output.
- **Reviews keep their remembered qualification.** `temrax review run` of `pin-9` denied a probe
  folder that exists only while the job runs its qualification probe. With a remembered
  qualification the Codex sandbox on Windows then refused every command, and the reviewer read
  nothing, so the remembered qualification was moved aside before each review start. With `pin-10`
  every deny path exists before the attempt, and a review runs with its remembered qualification.
- **The tool.** Reviews and submits on a base that names `pin-10` use the `pin-10` clone. A review
  whose base predates this change keeps the `pin-9` clone and the step before its start.

**The tag before the pull request is ready**, as for `pin-9`: the annotated tag `pin-10` is pushed on
`fffd65d` before this pull request is marked ready, and `git ls-remote` shows
`refs/tags/pin-10^{}` at that commit.

**The clone.** `pin-10` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `fffd65d`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`.

### The way back to `pin-9`

Returning to `pin-9` is one rule pull request that sets the pin record back to `pin-9` (`7d48eca`).
The configuration and the stage records stay: the loader of `pin-9` reads them. After the return:

- the queue run judges a review record `validity_unknown` again where the launcher judges it, and
  its output names no `views`;
- a pinned review on Windows needs the remembered Codex qualification moved aside before its start
  again;
- the observer reads the frozen package list again, so deliveries merged after the move to the merge
  subject count as unregistered;
- `temrax review run --probe-record` is gone again;
- the records written meanwhile stay readable, since `pin-10` writes the versions `pin-9` reads.

The return is reviewed through `pin-10`, the pin of its base, and submitted through the launcher,
whose gate only observes. When the launcher refuses, the owner adds it to the merge queue on the
platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

**The recovery class** (row M7.3c1,
[the queue gate](../design/queue-gate.md#binding-to-the-active-rule-entry)). Some returns belong to
the class: they set the pin record, the configuration and the launcher's three files back to their
bytes before the raise to `pin-10`, and change nothing of the queue gate's wrapper. The launcher
judges such a return with `pin-9`'s gate before the enqueue, even when `pin-10` can no longer be
checked on the host. Submit it with `--preceding-tool` naming the `pin-9` clone, which stays on the
host for this. The launcher takes the clone only when it stands at the pin that `main`'s history
names. The required run judges the class by `pin-9` as well: since row M7.3c2 its required file runs
the wrapper's version 3. A return that also keeps later changes of those files is no member:
`pin-10` judges it.

## Raising the pin to `pin-11`

`pin-11` names `fc7774e`, the commit of `main` that merged the launcher's confirmation check
([pull request 188](https://github.com/temrax/temrax/pull/188)). Its merge group run passed. Beyond
`pin-10` the pinned tool holds:

- a deny path left out of a Codex attempt only when its own entry is missing
  ([pull request 178](https://github.com/temrax/temrax/pull/178));
- a reviewer that read nothing gives no verdict: a completed Codex attempt whose session shows no
  command that read the checkout (`view_unread`), or the sandbox launcher's failure
  (`sandbox_unavailable`), ends the job blocked without a verdict and without using a round
  ([pull request 180](https://github.com/temrax/temrax/pull/180), with the CLI's Codex stub of
  [pull request 179](https://github.com/temrax/temrax/pull/179));
- the `deny.missing` roles in the CLI's description and the narrow doctor check of the GitHub
  settings ([pull requests 183](https://github.com/temrax/temrax/pull/183) and
  [181](https://github.com/temrax/temrax/pull/181));
- the recovery class as far as it reads the pinned tool
  ([pull request 182](https://github.com/temrax/temrax/pull/182));
- the confirmation of stage 1b: `temrax verify confirm` and the read-only query
  `temrax verify confirmation` ([pull request 187](https://github.com/temrax/temrax/pull/187)).

`pin-10` (`fffd65d`) stays the last good revision before it. The configuration stays version 5, and
review, gate and the queue gate stay `observing`. The verdict and decision records keep their
versions.

**What changes with it.**

- **The launcher's confirmation check wakes.** The launcher asks the pinned query only when the
  pin's commit holds it ([the check](#the-launchers-confirmation-check-stage-1b)). With `pin-10` it
  answered `pin_unsupported`; with `pin-11` it answers `missing` (`confirmation_missing` or
  `merge_conflict`) until the architect confirms a head, then `confirmed`. While the gate observes,
  the answer is a reason in the launcher's line and stops nothing.
- **Reviews re-qualify once.** The Codex provider's audit version is 2 from `pin-11` on, so the first
  review job through `pin-11` runs one qualification probe before it reviews; later jobs keep that
  qualification. A review whose session shows that the reviewer read nothing is no verdict.
- **The tool.** Reviews and submits on a base that names `pin-11` use the `pin-11` clone. A review
  or submit whose base still names `pin-10` keeps the `pin-10` clone.

**The tag before the pull request is ready**, as for `pin-10`: the annotated tag `pin-11` is pushed
on `fc7774e` before this pull request is marked ready, and `git ls-remote` shows
`refs/tags/pin-11^{}` at that commit.

**The clone.** `pin-11` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `fc7774e`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`.

### The way back to `pin-10`

Returning to `pin-10` is one rule pull request that sets the pin record back to `pin-10`
(`fffd65d`). The configuration and the stage records stay: the loader of `pin-10` reads them. After
the return:

- the launcher's confirmation check sleeps again (`pin_unsupported`), and the pinned tool has no
  `temrax verify confirm` or `temrax verify confirmation`; version-2 approvals written meanwhile stay
  in the approval store, and `pin-10` reads one only when asked for it by its digest, and then
  refuses it;
- a Codex review whose reviewer read nothing gives a verdict again, and the Codex provider's audit
  version returns to 1, with the qualification `pin-10` remembered for it;
- the records written meanwhile stay readable, since `pin-11` writes the versions `pin-10` reads.

The return is reviewed through `pin-11`, the pin of its base, and submitted through the launcher,
whose gate only observes. A return that sets only the pin record back belongs to the recovery class
when the configuration and the launcher's three files are unchanged since this raise: submit it
with `--preceding-tool` naming the `pin-10` clone, which stays on the host for this, and `pin-10`
judges it in the launcher and in the required run. When the launcher refuses, the owner adds it to
the merge queue on the platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

## Raising the pin to `pin-12`

`pin-12` names `fe45f2a`, the commit of `main` that merged the project tools named from the
lockfile ([pull request 206](https://github.com/temrax/temrax/pull/206)). Its merge group run
passed. Beyond `pin-11` the pinned tool holds:

- the approval store as a published record ref: the records command publishes
  `refs/temrax/approvals` with the other record refs
  ([pull requests 190](https://github.com/temrax/temrax/pull/190) and
  [191](https://github.com/temrax/temrax/pull/191));
- verify in the merge queue run (stage 1b): job P (`temrax gate queue-plan`), job V
  (`temrax verify queue-run`), the stage 1b options of job G's `temrax gate queue-run`, and the
  manifests of their artifacts ([pull request 194](https://github.com/temrax/temrax/pull/194));
- the queue run's history: the donor, the growth basis by package, growth before the start, the
  store-tip check and G's history artifact
  ([pull request 202](https://github.com/temrax/temrax/pull/202));
- project tools named by identity from `pnpm-lock.yaml` and bound by the run
  ([pull request 206](https://github.com/temrax/temrax/pull/206));
- riders from router stage 1, neutral for the switch and the allowance:
  - a subscription call's paid amount is unknown, not zero
    ([pull request 200](https://github.com/temrax/temrax/pull/200));
  - the profile probe classifies a failed probe, in the record only
    ([pull request 201](https://github.com/temrax/temrax/pull/201));
  - the router job record of version 2, written by default, and each probe's model call and
    provider recorded and valued in the observer
    ([pull requests 203](https://github.com/temrax/temrax/pull/203) and
    [204](https://github.com/temrax/temrax/pull/204)).

`pin-11` (`fc7774e`) stays the last good revision before it. The configuration stays version 5, and
review, gate and the queue gate stay `observing`. The verdict and decision records keep their
versions.

**What changes with it.**

- **The records publish five refs.** The launcher's records command publishes
  `refs/temrax/approvals` beside the other four, so a confirmation the architect stored reaches the
  origin with the records, where the queue run reads the approval store. The launcher's
  confirmation check answers as before: `confirmed` once stored, else `missing`.
- **Stage 1b is in the pin but inactive.** Its commands and options are there; the workflow of
  row M7.6c passes them. Without the stage 1b options `temrax gate queue-run` runs unchanged.
- **Every static step's identity changes once.** The type check, build, format check and lint name
  their tool `pkg-…` by its identity in place of `node` with a launcher path, so a confirmation
  stored before `pin-12` no longer corresponds to a plan of `pin-12`: the architect confirms such a
  head once more.
- **Reviews re-qualify once.** The probe's pass criteria are at version 3 (version 1 in `pin-11`),
  and a remembered qualification holds only for the criteria it passed, so the first Codex review
  through `pin-12` probes once before it reviews; later jobs keep that qualification. The pinned
  review writes the router job record of version 2.
- **The tool.** Reviews and submits on a base that names `pin-12` use the `pin-12` clone. A review
  or submit whose base still names `pin-11` keeps the `pin-11` clone.

**The tag before the pull request is ready**, as for `pin-11`: the annotated tag `pin-12` is pushed
on `fe45f2a` before this pull request is marked ready, and `git ls-remote` shows
`refs/tags/pin-12^{}` at that commit.

**The clone.** `pin-12` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `fe45f2a`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`.

### The way back to `pin-11`

Returning to `pin-11` is one rule pull request that sets the pin record back to `pin-11`
(`fc7774e`). The configuration and the stage records stay: the loader of `pin-11` reads them. After
the return:

- the records command publishes four refs again; `refs/temrax/approvals` stays at the origin as it
  was, and the launcher's confirmation check of `pin-11` reads the approval store of the records
  repository as before;
- the stage 1b commands leave the pinned tool, which changes nothing while no workflow passes
  their options;
- the static steps name their launcher path again, so a confirmation stored under `pin-12` no
  longer corresponds: the architect confirms such a head once more;
- the probe's pass criteria return to version 1, whose remembered qualification still holds where
  it was kept;
- the records written meanwhile stay readable, since the verdict and decision records keep their
  versions; router job records of version 2 written meanwhile stay, and `pin-11` does not read them.

The return is reviewed through `pin-12`, the pin of its base, and submitted through the launcher,
whose gate only observes. A return that sets only the pin record back belongs to the recovery class
when the configuration and the launcher's three files are unchanged since this raise: submit it
with `--preceding-tool` naming the `pin-11` clone, which stays on the host for this, and `pin-11`
judges it in the launcher and in the required run. When the launcher refuses, the owner adds it to
the merge queue on the platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

## Raising the pin to `pin-13`

`pin-13` names `e214407`, the commit of `main` that merged the billing switch at the profile probe
([pull request 215](https://github.com/temrax/temrax/pull/215)), after job P's subject from Q and B
([pull request 211](https://github.com/temrax/temrax/pull/211)). Its merge group run passed.
Beyond `pin-12` the pinned tool holds:

- job P resolves its subject itself: `temrax gate queue-plan --remote` reads Q's queue entry and
  the published records with G's readers and plans the pull request, the head and the contract G
  judges ([pull request 211](https://github.com/temrax/temrax/pull/211));
- router stage 1, complete:
  - the probe binds adapter, credential and profile, and obeys the job's controls
    ([pull request 205](https://github.com/temrax/temrax/pull/205));
  - the early-rejection usage rule follows the real client, so a clean billing rejection
    classifies as `credit_exhausted` ([pull request 208](https://github.com/temrax/temrax/pull/208));
  - subscription billing needs a personal host: the host mark
    ([pull request 209](https://github.com/temrax/temrax/pull/209));
  - a cancelled WSL request leaves no process and no timer behind
    ([pull request 210](https://github.com/temrax/temrax/pull/210));
  - the billing switch is decided at the profile probe
    ([pull request 215](https://github.com/temrax/temrax/pull/215));
- the observer's register rows for its second purpose and the collector that reads a source again
  as the same event ([pull requests 213](https://github.com/temrax/temrax/pull/213) and
  [214](https://github.com/temrax/temrax/pull/214)).

`pin-12` (`fe45f2a`) stays the last good revision before it. The configuration stays version 5, and
review, gate and the queue gate stay `observing`. The verdict, decision and router job records keep
their versions: the job record's `attempts` and `switches` were reserved fields.

**What changes with it.**

- **The host mark is required.** From `pin-13` on every subscription adapter refuses construction
  on a host without the personal-host mark (`subscription_not_personal`): the Codex subscription
  route of the pinned review and every Claude subscription route. Before any review uses `pin-13`
  on this host, the owner marks it once with `pin-13`'s CLI:

  ```text
  node <the pin-13 clone>/packages/cli/src/main.ts host mark-personal --subscription openai,anthropic
  ```

  `temrax doctor` then shows `host.personal` with both IDs. Without the mark the pin behaves on the
  host like a server: `doctor` reports `host.personal` as `unmarked`, and a subscription probe is
  blocked before any launch. `temrax host unmark` revokes the mark. CI never reads it.

- **The switch at the probe is live.** Under `api-first`, a clean billing rejection of the API probe
  (`credit_exhausted`, `spending_limit`) switches the job to the same provider's subscription when
  the adapter declares the reason for the operation and the host mark covers the provider; every
  other failed probe stops `probe_failed`. So a Codex-authored pull request gets its Claude review
  on the subscription when the Anthropic API credit is empty. The job record holds the attempts and
  the switches.
- **Reviews re-qualify once.** The probe's pass criteria are at version 4 (version 3 in `pin-12`)
  and the launcher script audit at version 3 (version 2), so the first review of each route
  through `pin-13` probes once before it reviews; later jobs keep that qualification.
- **Stage 1b's P runs.** The shadow of row M7.6c can start P with only Q and B.
- **The records publish five refs**, as with `pin-12`.
- **The tool.** Reviews and submits on a base that names `pin-13` use the `pin-13` clone. A review
  or submit whose base still names `pin-12` keeps the `pin-12` clone, which needs no mark.

**The tag before the pull request is ready**, as for `pin-12`: the annotated tag `pin-13` is pushed
on `e214407` before this pull request is marked ready, and `git ls-remote` shows
`refs/tags/pin-13^{}` at that commit.

**The clone.** `pin-13` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `e214407`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`. Then the host mark, then the first review
through it.

### The way back to `pin-12`

Returning to `pin-12` is one rule pull request that sets the pin record back to `pin-12`
(`fe45f2a`). The configuration and the stage records stay: the loader of `pin-12` reads them. After
the return:

- the host mark stays on the host; `pin-12` does not read it, and its subscription routes need none;
- the switch at the probe leaves the pinned tool: under `api-first` an exhausted API credit at the
  probe stops the job again;
- the probe's pass criteria return to version 3 and the script audit to version 2, whose remembered
  qualifications still hold where they were kept;
- `gate queue-plan` takes the pull request, its head and the contract file again, so the shadow's P
  plans nothing and G judges verify missing;
- the records written meanwhile stay readable, since the verdict, decision and router job records
  keep their versions.

The return is reviewed through `pin-13`, the pin of its base, and submitted through the launcher,
whose gate only observes. A return that sets only the pin record back belongs to the recovery class
when the configuration and the launcher's three files are unchanged since this raise: submit it
with `--preceding-tool` naming the `pin-12` clone, which stays on the host for this, and `pin-12`
judges it in the launcher and in the required run. When the launcher refuses, the owner adds it to
the merge queue on the platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

## Raising the pin to `pin-14` and the configuration to version 6

`pin-14` names `cb0c7b4`, the commit of `main` that merged the review starter and the contract-head
tool reading configuration version 6
([pull request 223](https://github.com/temrax/temrax/pull/223)). Its merge group run passed. With
it, [`temrax.config.json`](../../temrax.config.json) moves to version 6 in the same pull request,
because `pin-13` cannot read version 6 and `pin-14` sends nothing without a data release. Beyond
`pin-13` the pinned tool holds:

- the project's data release (REQ-SEC-003):
  - configuration version 6 and its reader, `security.providerData`
    ([pull request 219](https://github.com/temrax/temrax/pull/219));
  - the router sends only under it: no release, or a provider or operation it does not name, and
    nothing is sent; a provider's view is built under its release
    ([pull request 220](https://github.com/temrax/temrax/pull/220));
- the review starter and the contract-head tool take version 5 or later
  ([pull request 223](https://github.com/temrax/temrax/pull/223));
- the preliminary local judgement and the CLI gate under a required queue gate
  ([pull request 222](https://github.com/temrax/temrax/pull/222));
- job V takes the contract's authorization from P's plan
  ([pull request 224](https://github.com/temrax/temrax/pull/224)), and the shadow's wrapper version
  4 runs P, V and G in the merge queue run
  ([pull request 212](https://github.com/temrax/temrax/pull/212));
- the observer's collection reads everything the project names, and the client sources are read by
  structure ([pull requests 221](https://github.com/temrax/temrax/pull/221) and
  [216](https://github.com/temrax/temrax/pull/216)).

`pin-13` (`e214407`) stays the last good revision before it. Review, gate and the queue gate stay
`observing`. The verdict, decision and router job records keep their versions, and so do the probe's
pass criteria (version 4) and the launcher script audit (version 3): no route re-qualifies.

**This repository's data release** (the owner's decision of 2026-12-11):

| Provider    | Operations       | Sides               | Attachments | Exclusions of its own |
| ----------- | ---------------- | ------------------- | ----------- | --------------------- |
| `openai`    | `review`, `role` | `base`, `candidate` | no          | none                  |
| `anthropic` | `review`         | `base`, `candidate` | no          | none                  |

Every role of `router.assignments` (`review-of-claude`, `review-of-codex`, `review`) runs a review
through `openai-review` or `anthropic-review`, so every pair of provider and operation the file uses
is released; `scripts/test/self-hosting.test.ts` holds both. Google has no entry; it gets one with
its own packages. The release narrows nothing, so every view and its hash stay what the global
rules give, and the gate's comparison under the global rules (until M1.S1d) reads no verdict of
this repository as `view_changed`.

**What changes with it.**

- **Nothing is sent without the release.** A review, a role call or a probe of `pin-14` refuses
  before any call when the configuration names no release (`provider_data_missing`) or does not
  release the provider for the operation (`provider_data_unreleased`). `temrax doctor
--probe-profiles` with `--config-dir` probes only a provider the release names for `review`.
- **The host mark stays.** It is a host file and carries over from `pin-13`; `temrax doctor` shows
  `host.personal` with `openai` and `anthropic`.
- **The tool.** Reviews and submits on a base that names `pin-14` use the `pin-14` clone. A review or
  submit whose base still names `pin-13` keeps the `pin-13` clone.

**The tag before the pull request is ready**, as for `pin-13`: the annotated tag `pin-14` is pushed
on `cb0c7b4` before this pull request is marked ready, and `git ls-remote` shows
`refs/tags/pin-14^{}` at that commit.

**The clone.** `pin-14` gets a tool clone of its own by the unchanged procedure of
[the pin](#the-pin): a detached clone at `cb0c7b4`, `pnpm install --frozen-lockfile` and, on
Windows, `node scripts/keeper-runtime.ts install`. The host mark needs no new step.

### The way back to `pin-13`

`pin-13` cannot read version 6: its loader refuses the file with `unsupported_version`. Returning
to `pin-13` is therefore one rule pull request that sets the pin record back to `pin-13`
(`e214407`) **and** `temrax.config.json` back to version 5 without `security.providerData`, in the
same pull request, as at the raise from `pin-7` to `pin-8`. It was practised once against a scratch
copy: `pin-13`'s CLI (`temrax slot status --config-dir`) reads the version-5 file of `cb0c7b4` and
refuses this version-6 file with `config_refused`, `unsupported_version`. After the return:

- `pin-13` sends without a data release check, as before `pin-14`;
- the starter and the contract-head tool at the base still take version 5 or later;
- the records written meanwhile stay readable, since the record versions did not change.

Either form is reviewed through `pin-14`, the pin of its base. A return that restores both files
exactly as they stood before this raise, with the launcher's three files and the queue gate's
wrapper unchanged since, belongs to the recovery class: the launcher compares the head with the
state before the raise, and `pin-13` judges it in the launcher and in the required run. Submit it
with `--preceding-tool` naming the `pin-13` clone, which stays on the host for this; without the
option the launcher refuses with `preceding_tool_missing`. A return whose configuration differs from
that state, because a later pull request changed it, is not of the recovery class: `pin-14` judges
it, and the launcher's gate only observes. When the launcher refuses either form, the owner adds it
to the merge queue on the platform, as for `pin-8` ([when the gate blocks its own repair](#the-way-back)).

## Raising the pin to `pin-15` and the configuration to version 7

`pin-15` names `3e0845c`, the merge of the [worker path](../design/work-path.md)
([pull request 245](https://github.com/temrax/temrax/pull/245)). The pin and
[configuration version 7](../design/config-v7-work.md) move together. The base still selects
the tool, so `pin-14` reviews this change. All stages, review assignments and family policies
stay in place. The personal host mark carries over. The probe criteria and script audit stay
at versions 4 and 3 respectively.

The project adds `work` only to the `openai` release (REQ-SEC-003). It keeps `review` and
`role` for `openai` and only `review` for `anthropic`. Both entries cover base and candidate
with no attachments or extra exclusions. The router reads the release from the base of the
project whose code it sends.

The architect selects `work-codex-xhigh` (`openai-work-xhigh`, effort `xhigh`) for protective
packages and packages that require substantial design work. For all other packages the architect
uses the default `work-codex` (`openai-work`, effort `high`). Both roles share four turn slots
across the project. Each turn has a three-hour limit.

The worker path uses the native `codex-cli` subscription with no API fallback.
The observer can read work results in version 2.
The project leaves `observation.measurementLine` absent, so automatic posting stays off.

On a scratch base both authors passed the starter check and a full review of an example
change recorded an approval. With a stub client the worker started once. Removing `work`
from the release stopped it before login with `provider_data_unreleased`. The same release
check rejects `anthropic` for work. The CLI rejects an Anthropic profile even earlier with
`route_unsupported` because it has no writer for that provider. Neither refusal starts a client.

At this pin `doctor --config-dir` reports `role_entries_skipped` for both worker roles. It checks
every router assignment for a review policy. Neither worker role has one or can take reviews.

### The way back to `pin-14`

Restore **both files in one rule pull request** from the parent of the raise on `main`.
Restore `temrax.pin.json` pointing to `pin-14` (`cb0c7b4`) and the complete version 6
`temrax.config.json`, including its original provider release. This removes the worker
assignments, profiles, turn limits and permission to send work. In a scratch copy,
`pin-14`'s `temrax slot status --config-dir` refused version 7 with `unsupported_version`
and succeeded after both files were restored.

Keep the `pin-14` clone. For an exact restoration with unchanged launcher and queue wrapper,
pass that clone as `--preceding-tool` so the preceding pin judges the recovery. The base pin
still handles the review.

## Raising the pin to `pin-16`

`pin-16` names `b7c5560e` ([pull request 278](https://github.com/temrax/temrax/pull/278)).
It includes [verification in parts](../design/verify-parts.md) and separates work roles
from review. Configuration version 7, the project release, host mark and stages carry over.
The base selects `pin-15` for review of the raise. The required workflow stays on version 3.

In the shadow, P publishes one to eight assignments. Each V job uses the tools for its
own files. G checks the complete set in index order. The first live proof needs a confirmed
plan with several parts, passing V jobs and a verified join in G. A green workflow alone
also covers runs in which P had no confirmation and V never started.

On the new tool clone `doctor` passed with both providers marked and the review roles
resolved. A review of an example change read both versions and recorded an approval.

### The way back to `pin-15`

Restore `temrax.pin.json`, `.github/workflows/queue-gate-shadow.yml` and the complete
`scripts/queue-gate/v4/` directory from the parent of the raise in one rule pull request.
Include the corresponding wrapper tests. Keep configuration version 7. The older CLI
rejects `queue-plan --parts`, so the workflow and its launcher must return together.
In a scratch copy the restored wrapper passed the workflow check, built the single-run
command and `pin-15` read the configuration successfully.

Keep the previous clone. For an exact recovery with unchanged required wrapper and local
launchers, use it as `--preceding-tool`. The base pin still reviews the recovery.

## Raising the pin to `pin-17`

`pin-17` names `1e75ee49` ([pull request 286](https://github.com/temrax/temrax/pull/286)).
The base selects `pin-16` for review of the raise. Configuration version 7, the host mark,
the stages and both queue workflows carry over.

On copies of the same contract store, `pin-16` refused `gate records` with
`approver_revision` at revision 2 of M7.15. The base lists that revision's approver.
`pin-17` accepted the revision and returned all five [record tips](../design/published-records.md).
The launcher can now publish the choice that P needs to find a confirmed plan. A live
multipart run still needs a confirmation for the predicted merge.

When the required version 4 wrapper passes the history folder without a plan digest,
`pin-17`'s CLI refuses it. That gate refusal alone does not turn the run red while the gate
observes. [Returning to `pin-17`](#the-way-back-to-pin-17) requires restoring the pin record,
the version 4 wrapper files and their tests together.

### The way back to `pin-16`

While version 4 is the shadow, restore only `temrax.pin.json` from the parent of the raise
in one rule pull request. Keep configuration version 7 and both workflows. The previous tool
supports verification in parts, but it will again refuse publication on a store containing
an approver revision.

## Raising the pin to `pin-18`

`pin-18` names `d4e0b882` ([pull request 301](https://github.com/temrax/temrax/pull/301)).
The base selects `pin-17` for review of the raise. Configuration version 7, the host mark,
the stages and both workflow files carry over.

The [version 4 wrapper](../design/queue-gate.md#the-wrapper-version-4-row-m76c) hands G
the manifest digest even when V reports a domain refusal. G can then explain the refusal
and record missing verification while observing. Every merge group run carries the history
forward, including a run without a plan.

### The way back to `pin-17`

If version 4 is required, first [return to version 3](#returning-the-required-workflow-to-version-3).
With version 3 required, restore `temrax.pin.json`, `scripts/queue-gate/v4/` and its two tests
from the parent of the raise in one rule pull request. Keep the workflows and configuration
version 7 unchanged. The old wrapper again omits history without a plan and fails V's job
on a domain refusal.

Keep the `pin-17` clone and pass it as `--preceding-tool` when submitting the exact recovery
through the base launcher. Without that option the launcher refuses with `preceding_tool_missing`.

## Raising the pin to `pin-19`

`pin-19` names `8782ea9c` ([pull request 297](https://github.com/temrax/temrax/pull/297)).
The base selects `pin-18` for review of the raise. The required workflow keeps its version 4
wrapper. Configuration version 7 and all stages stayed unchanged at the pin change.
The queue gate observed until [M7.11](#the-raise-of-the-queue-gate-m711).
The five consecutive pull requests and the independent probes for the move to `required`
must use this same revision.

G at `pin-19` replayed each run's recorded plan and eight verification parts.
For [run 49129964749](https://github.com/temrax/temrax/actions/runs/49129964749) it reproduced
`growth_blocked` with `inventory_missing`. Using that run's history, G verified the join for
[run 49131632003](https://github.com/temrax/temrax/actions/runs/49131632003) and produced the
same green record, `5f554ff2ed846bb14b197a34afb18703d106bc831c89e128c2b27190ad8b0818`.

### The way back to `pin-18`

This procedure applied before M7.11. See [the way back after M7.11](#the-way-back-after-m711)
for the configuration that recovery now requires.

Restore only `temrax.pin.json` from the parent of the raise in one rule pull request.
Submit it through the base launcher with `--preceding-tool` pointing to the retained
`pin-18` clone. Keep the required workflow, wrapper and configuration in place.

`pin-18` supports the [version 4 wrapper](../design/queue-gate.md#the-wrapper-version-4-row-m76c).
P can plan verification in parts. V writes a manifest even on a domain refusal (exit 1).
G accepts the ordered part digests and judges growth. It writes history even without a plan.

In [team mode without a queue](../design/gate-command.md#team-mode-without-a-queue), `pin-18`
cannot transfer a confirmation after the base moves, even when the selection still matches
and the change has no test impact (M7.14v).

The local CLI also loses [known failures by test case](../design/verify-known-failing.md)
(M4.P4k). It cannot use an approved list bound to the base commit, step, file and case to
report expected failures or omit a step whose cases are all on the list.

## Raising the pin to `pin-20`

`pin-20` names `95816a4b` ([pull request 319](https://github.com/temrax/temrax/pull/319)).
The base selects `pin-19` for review of the raise. Configuration version 7 and all stages
stay unchanged. G rebuilds the review view and checks base movement against it. That view
now covers only what the change touches (M7.21v).
Verdicts built before `pin-20` get `view_changed` once and need one fresh review.

The pin also carries the app bot noreply check (M7.18f), the `pin-19` count, deterministic
probes and live team evidence (M7.10p, M7.10q, M7.10e), the shrinkwrap refusal oracle
(M7.10c4) and recovery instructions for `pin-17` through `pin-19` (M7.10c3).

Apart from M7.21v, which changes when a base movement makes a verdict stale, what V and G
decide has stayed the same since the count at `pin-19`. Two changes affect
only diagnostics. V now names a distinct reason for each stop before its first step
(M7.10c2, [pull request 314](https://github.com/temrax/temrax/pull/314)). The node stack
now names the exact mix of lockfiles in each error without changing the planning outcome
(M7.10c4, [pull request 316](https://github.com/temrax/temrax/pull/316)).

Review reporting changed outside G. In every base mode, only the account named in the
verdict record can report a reused team verdict
(M7.10c5, [pull request 317](https://github.com/temrax/temrax/pull/317)). This check has
no effect in single-user mode.

The decision of 2026-12-13 makes `pin-20` the last pin before the move to `required`.
Two targeted live proofs at `pin-20` test how G checks base movement against the scoped
review view (M7.21v, [pull request 319](https://github.com/temrax/temrax/pull/319)).
They replace a new count of five consecutive pull requests.

- A landing in an imported package makes a pending verdict stale.
- An unrelated landing leaves it current.

### The way back to `pin-19`

Restore only `temrax.pin.json` from the parent of the `pin-20` change in one rule pull
request. The return stays in the recovery class only if `temrax.config.json` and the three
local launcher files have all stayed unchanged since the `pin-20` change. The rule pull
request must not touch the required workflow or the wrapper.
In that case, submit it through the base launcher with `--preceding-tool`
pointing to the retained `pin-19` clone. Otherwise, `pin-20` judges the head and you
submit it without `--preceding-tool`.

M7.11 changed the configuration after the move to `pin-20`, so this return must now also
restore the configuration and its test assertions as described in
[the way back after M7.11](#the-way-back-after-m711).

Returning to `pin-19` gives up the scoped review view. The gate rebuilds the whole-tree
view for verdicts built at `pin-20`. They get `view_changed` and need one fresh review.

The return also removes the account check for reused team verdicts in every base mode
(M7.10c5), V's distinct stop reasons (M7.10c2) and the exact mixed lockfile errors
(M7.10c4). The account check has no effect in single-user mode. The lockfile errors show
only in repositories with more than one lockfile, which this repository does not have.

## Raising the pin to `pin-21`

`pin-21` adds only M7.21v2 ([pull request 324](https://github.com/temrax/temrax/pull/324)) to `pin-20`.
It replaces `pin-20` as the last pin before the move to `required`. Both targeted live proofs run at `pin-21`.
To return to `pin-20`, follow [the way back to `pin-19`](#the-way-back-to-pin-19) above
and point `--preceding-tool` at the retained `pin-20` clone. Since `pin-20` refuses reviews
with a scoped view, any review during the return must use `pin-21` again or cover a change
entirely outside `packages/` and `docs/`.

## The raise of the queue gate (M7.11)

On 2026-12-13 the owner raised `queue-gate`, `verify` and `evidence.verify.effectLevel` to
`required` at `pin-21` ([pull request 312](https://github.com/temrax/temrax/pull/312)).
In each merge group P plans the confirmed checks, V runs the parts and G judges the joined
evidence. A passing server verification clears `verify_observing`. A missing or failed
verification blocks the merge.

If the run whose group commit is the base B is not a valid
[history donor](../design/queue-gate.md#history-retention-and-evidence-import)
(it is not the latest successful attempt, its history artifact is missing, or B landed by
another path), G has no growth basis and blocks the first group until the owner approves growth.

In single-user mode the local `gate` record, `mergeGovernance.gate.effectLevel` and
`mergeGovernance.verdict.effectLevel` stay `observing` (record 0011, decision 4).
The [preliminary check](#a-submit-under-a-required-queue-gate-row-m77b) needs no local
verify run. The launcher still requires `--green`, accepts the placeholder of 64 zeros and
omits the option from the preliminary check. It records a missing confirmation and allows
submission, including for a rule pull request. Without a valid confirmation P cannot plan
and the group cannot land.

The owner based the decision on the [M7.10 count](m7-evidence.md) of five consecutive pull
requests and the independent probes at `pin-19`, and on
[two targeted live proofs at `pin-21`](#raising-the-pin-to-pin-21) for the scoped review view.
The time measure compares elapsed time from ready for review to merge for five deliveries
before the raise and five after it.
For a documentation change, a product change and a repair, record reruns and runner minutes
alongside that elapsed time.

### The way back after M7.11

- **A working gate.** In one rule pull request lower both stage records and
  `evidence.verify.effectLevel` to `observing`. Evidence of a defect suffices.
  In the same pull request, update the configuration assertions in `scripts/test/self-hosting.test.ts`
  and `packages/core/test/evidence.test.ts` and the stage tables in `README.md` and this file.
- **A broken gate under `required`.** Submit one rule pull request through the base launcher
  with `--preceding-tool` pointing to the retained `pin-20` clone. The launcher selects that
  tool only if the change belongs to the
  [recovery class](../../scripts/queue-gate/v4/recovery.ts).

  Walk the base's first parents to the most recent commit that changed the pin record.
  Its first parent supplies the reference bytes for the pin record, `temrax.config.json`
  and the three local launchers (`scripts/pinned-gate.ts`, `scripts/pinned-review.ts` and
  `scripts/checked-gh.ts`). The current base supplies the reference bytes for the required
  workflow and its wrapper, including the full import graph. The predicted merge at submit
  and the group commit in the queue must each match both sets byte for byte.

  M7.11 changed the configuration after the move to `pin-21`. Restoring the pin alone now
  gives `config_not_preceding` and leaves `pin-21` in charge. To qualify, restore the pin
  record and configuration together from the parent of the `pin-21` change.
  In the same rule pull request, update the configuration assertions in
  `scripts/test/self-hosting.test.ts` and `packages/core/test/evidence.test.ts` and the stage
  tables in `README.md` and this file.

- **A broken wrapper.** Hold submits until the queue is empty. The owner
  [repoints the ruleset entry](../design/queue-gate.md#the-pin-and-the-way-back) to the
  repair commit and returns it to `main` with the queue empty after the repair lands.
  Backlog item M7.CD9 asks for a repair without owner intervention.

## Returning the required workflow to version 3

Row M7.6d2 leaves the ruleset, `pin-18` and the `observing` stage in place. To repair a
broken version 4 in **one rule pull request**, use the
[owner's repair procedure](../design/queue-gate.md#the-pin-and-the-way-back). A direct revert
under the branch pin would fail with `required_file_changed`. There is no green version 3
shadow on the new base.

1. Restore `.github/workflows/queue-gate.yml` from `a0101935` and update the workflow tests.
   Keep the matching `scripts/queue-gate/v3/` files, restoring them too if M7.6d3 has removed
   them. Leave the pin and configuration alone.
2. Hold submits until the queue is empty. The owner points the existing workflow entry at
   the repair branch, pinned to the repair commit. Push a fresh head with the same workflow
   and wrapper bytes. Parts 1 and 2 now compare the candidate with that repair commit.
3. Use the local launcher from the current base and its `--tool` checkout of the base pin.
   Its imports must be available on the base, including the version 3 readers until M7.6d3.
   Changing the required workflow excludes the pin recovery class, so the launcher needs
   no `--preceding-tool`. Review and submit the repair through the normal checks.
4. Once it lands and the queue is empty, the owner returns the entry to `refs/heads/main`
   without a commit. Check the main audit with the branch pin restored. Other pull requests
   need fresh heads after each change of the entry.

## The launcher's confirmation check (stage 1b)

Before the enqueue, after the gate's judgement, the launcher asks the pinned
`temrax verify confirmation` whether the head's predicted merge is confirmed under the contract:
the base tip, the expected head, their merge's tree and the contract's digest. The architect writes
the confirmation with `temrax verify confirm` in the architect's own session; row M7.5a2 added both
commands. The answer is the field `confirmation` of the launcher's line: `confirmed` with the
approvals' digests, `missing` with the query's reason, `pin_unsupported`, or `failed` with the
query's refusal code or none.

- The check stays dormant until a pin carries row M7.5a2. A pin without the query's file
  `packages/cli/src/verify-confirm.ts` is not asked; the line says `pin_unsupported`. `pin-10` is
  such a pin.
- While the gate observes, no answer stops the enqueue. The check never throws: a query that cannot
  start, answers outside its form or breaks is recorded as `failed`, and the launcher enqueues
  exactly as without the check. An answer counts only as the answer to the question asked: the
  query's own command and operation, the exit it reports equal to the process's, and the base and
  head it names the ones asked; a refusal code is kept only from a refusal line of `verify` that repeats
  the process's exit. A missing confirmation is a reason in the line, not a stop.
- The publication of the confirmation with the records comes with a later row. A missing
  confirmation never stops the submit, under a required queue gate either (next section).

## A submit under a required queue gate (row M7.7b)

The command is the same. The base's last `queue-gate` record chooses what the launcher does
([the queue gate](../design/queue-gate.md), "The launcher under `required`"). While it is absent or
`observing`, everything above holds. Since [M7.11](#the-raise-of-the-queue-gate-m711) it is
`required`.

1. The base's pin, or for a head of the recovery class the preceding pin, must carry
   `temrax gate --preliminary` (`pin-14` or later); an older pin refuses `pin_unsupported`
   before anything is written, and its way back is the owner's enqueue, as for an unknown pin.
2. After today's checks the pinned preliminary judgement runs. Only `evidence_pending` goes on:
   every reason is pending evidence the queue run produces (`verify_missing`,
   `verify_observing`). A missing, blocking or stale verdict, a contract or scope reason, a mixed
   rule change or a refusal stops the submit, with the answer in the line's `stop`: fix it and
   submit again.
3. The confirmation is asked and recorded, and stops nothing: the queue run's planner decides which
   confirmation counts. Without one, the queue run does not land; the architect confirms with
   `temrax verify confirm` before the submit.
4. The records are published; a refusal stops. Moved stores are read and published again, three
   runs of the records command at most, under `observing` as well.
5. Only then the expected head is enqueued. The queue run's decision on the group commit lets it
   land (REQ-GATE-010); the landing on a green decision comes with the switch of the required set.

A stop exits 2 and enqueues nothing. Every pinned child runs with a temporary folder the launcher
owns, below the CLI's private `.temrax/state` in the home folder (any CLI command that keeps
state creates it; under `required` the submit refuses without it), so a session's own `TEMP` cannot make a
verdict's view unbuildable.

## Fallback while the router was observing

From `pin-1` to `pin-2`, while the router was `observing`, a refusal of the starter, a blocked job
or a defect found in `result.json` sent that review round to the external review tool; the pull
request named, for each review round, the router that ran it and, for a fallback, the starter's
refusal code or the job's cause. Since the router is `required` this fallback is gone; the
[stage plan](#stage-plan) says what happens instead.
