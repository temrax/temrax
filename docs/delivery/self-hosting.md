# Self-hosting: stage plan, pin and pinned reviews

Temrax develops itself as an ordinary user project ([record 0016](../architecture/adr/0016-self-hosting-and-stages.md)).
A part that checks Temrax's own pull requests runs from a pinned revision, never from the pull
request it checks. This file explains the records; the records themselves are machine-readable and
read from the base commit of each pull request:

- [`temrax.pin.json`](../../temrax.pin.json): the pin, a tag and its commit (REQ-DIST-006).
- [`temrax.config.json`](../../temrax.config.json): the stage plan (`delivery.stages`) and the
  review configuration of the router.

## Stage plan

Stages follow the ladder of record 0016: `built`, `accepted`, `observing`, `required`, and
`suspended`. Raising a stage needs the owner's decision; evidence of a defect is enough to lower it.
Both are rule pull requests. The table equals the configuration records; a test keeps them equal.

<!-- stage-plan:start -->

| Component   | Ladder step | Stage     | Since      | From pin | Evidence                                     |
| ----------- | ----------- | --------- | ---------- | -------- | -------------------------------------------- |
| `stage0-ci` | 0           | required  | 2026-12-01 | –        | [scaffold-evidence.md](scaffold-evidence.md) |
| `hooks`     | 0           | required  | 2026-12-01 | –        | [scaffold-evidence.md](scaffold-evidence.md) |
| `router`    | 1           | observing | 2026-12-02 | `pin-2`  | [router-evidence.md](router-evidence.md)     |

<!-- stage-plan:end -->

Not yet built, so not in the plan: the observer (step 2), slots (3), `verify` (4), `review` and
`gate` (5), the procedure pack with the client adapters (6) and the team gate (7). The supervisor is
no step of its own; it runs under the router.

**The router on trial.** While the router is `observing`, it is the only review route of Temrax's
own pull requests for three pull requests in a row, and each `result.json` is read for its view,
omissions and cost. A defect found there, a refusal of the starter or a blocked job sends the
review back to the external review tool that checked Temrax before; the stage is then lowered by a
rule pull request. `required` follows only on the owner's decision after the trial.

## The pin

- Tags of the form `pin-<n>`, annotated, on a commit of `main` whose required checks passed. They
  never match `v*`, so the release workflow does not start, and CI does not run on tag pushes. The
  tag ruleset blocks update and deletion of `refs/tags/pin-*` as it does for `refs/tags/v*`.
- A pin is never moved or deleted. Raising the pin is a rule pull request that names the new tag and
  commit; the previous pin stays the last good revision.
- The pinned router runs from a separate clone of this repository at the pinned commit, one folder
  per pin, outside every worktree. Nobody commits there; its dependencies are installed with
  `pnpm install --frozen-lockfile`.

## Running a pinned review

From a checkout on `main` (never from a pull request worktree):

```text
node scripts/pinned-review.ts --author claude|codex --repository <checkout of the pull request>
     --base <full commit of main> --candidate <full commit> --prompt-file <contract>
     --out <new folder outside both checkouts> --tool <pinned clone>
     [--git <git executable>] [--claude <Claude CLI, for a Codex author>]
     [--codex <Codex CLI, for a Claude author on Windows>] [--check]
```

The starter refuses before any model call unless:

1. the base is a commit of `origin/main` and the candidate contains it;
2. the starter itself equals `scripts/pinned-review.ts` at the base;
3. `temrax.pin.json` and `temrax.config.json` read at the base have their form, the router's stage
   is `observing` or `required`, and every profile of the author's role is of the other provider;
4. the pinned clone is outside the pull request's checkout, clean, at the pinned commit, and the
   tag names that commit both in the clone and at `origin`; a moved, deleted or missing tag
   refuses;
5. with `--codex`: the author is Claude, the host is Windows, the Codex CLI exists, and its home
   `.temrax/codex-native` below the user's home exists outside both checkouts.

It then runs `temrax route` of the pinned clone with an argument list of its own: role
`review-of-claude` (an OpenAI reviewer over the Agents API) for a Claude author or
`review-of-codex` (an Anthropic reviewer over the Claude CLI) for a Codex author, route
`api-first`, the author's provider as caller, `result.json` and `answer.md` in `--out`. It never
passes a configuration folder, so the router reads its configuration from the base. `--check`
stops after the checks.

**The Codex CLI as subscription fallback.** For a Claude author on Windows, `--codex` adds the
Codex CLI on the `native` launcher with the Codex home `.temrax/codex-native` below the user's
home; the caller cannot name another home or launcher. The router registers it as the OpenAI
provider's subscription adapter. The job still starts on the Agents API: the billing rule reaches
the Codex CLI only after the API attempt ended with exhausted credit, a reached spending limit or
an unavailable API, and only after the client's read-profile probe passed in that job. The client
runs under a forced subscription login and gets no API key, so it cannot bill the API account. A
Codex author never gets it: its reviewer is Anthropic's, and the Codex CLI would review its own
provider's work. Without `--codex` such an outcome stops the job, and the round falls back as
below. `starter.json` in `--out` records the pin, the commits, the role, the argument
list and the exit code.

The job budget `router.maxBudgetUsd` holds inside each API attempt (see the router's
[limits and budgets](../../packages/router/README.md#limits-and-budgets)); the job time limit is
`router.timeoutMs`.

A contract never quotes content of a file the view withholds; the router refuses such a request
before any call (`request_refused`). No tracked file of this repository is withheld by the fixed
secret recognizers, and a test keeps it so.

The job budget of Temrax's own reviews is a ceiling for the worst case, 20 USD per job. At
`pin-2` the router bounds an Agents API attempt without the provider's usage, which arrives only
when the turn ends, and that bound is several times the billed cost (gap below); a lower ceiling
stops large reviews before their verdict. The ceiling is the owner's decision; the replay of #35
under the raise to `pin-2` below shows why 8 USD was not enough.

**Named gap at `pin-2` (owner decision), closed on `main` by #44: a review as large as the replay
of #35 does not finish within 20 USD.** Once a review's context passes 272 KB, the `pin-2` bound
reserves about 1.9 USD per model response, about 14 times its cost. Such a round stops with
`budget_exceeded` and falls back as below, recorded. Since #44 the OpenAI channel runs the
Responses API and keeps the budget with the usage the provider reports for each response; the same
replay now reaches its verdict at a bound of 1.24 USD (see the cost bound from reported usage
below). Temrax's own reviews get it with the next pin.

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

**Gap at `pin-2`: the in-attempt budget bound stays about 5 to 10 times the billed cost** on the
Agents API route; the factor grows with the context a review reads (see the raise to `pin-2`
below). The API reports usage only when the turn ends, so the bound still counts one token per byte
and every context token at the uncached rate. The bound stays an upper bound, so the budget holds.
#44 closes the gap on `main` with a route that reports usage per model response (below).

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
  finish within either ceiling; its round falls back as below.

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

**One job per host.** `temrax route` reads Git through one persistent supervisor slot. Of three
replays started at the same moment, one was blocked before any call (`end_unconfirmed`, no cost)
and passed when run alone. Pinned reviews on one host run one at a time.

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

## Fallback

A refusal of the starter (exit 3), a blocked job (exit 2, 3 or 4 of `temrax route`) or a defect
found in `result.json` sends that review round to the external review tool. The pull request names,
for each review round, the router that ran it and, for a fallback, the starter's refusal code or the
job's cause. Nothing falls back silently or automatically.
