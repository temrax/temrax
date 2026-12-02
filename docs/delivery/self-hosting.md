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

The job budget of Temrax's own reviews is a ceiling for the worst case, 8 USD per job. Inside an
Agents API attempt the router bounds the cost without the provider's usage, which arrives only when
the turn ends, and that bound is several times the billed cost (open gap below); a lower ceiling
stops ordinary reviews before their verdict.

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

**Open gap: the in-attempt budget bound stays about 5 to 9 times the billed cost** on the Agents API
route. The API reports usage only when the turn ends, so the bound still counts one token per byte
and every context token at the uncached rate. The bound stays an upper bound, so the budget holds.
A route that reports usage per model response would close the gap; it is a candidate for a later
package.

## Fallback

A refusal of the starter (exit 3), a blocked job (exit 2, 3 or 4 of `temrax route`) or a defect
found in `result.json` sends that review round to the external review tool. The pull request names,
for each review round, the router that ran it and, for a fallback, the starter's refusal code or the
job's cause. Nothing falls back silently or automatically.
