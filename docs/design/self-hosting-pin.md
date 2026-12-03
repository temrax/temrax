# Design note: first pin, stage plan and pinned review starter

Scope: REQ-DIST-006 and step 1 of the self-hosting ladder in
[record 0016](../architecture/adr/0016-self-hosting-and-stages.md). Temrax's own cross-family reviews
move from an external review tool to the Temrax router at a pinned revision. This is a rule change:
the first pin has no predecessor, so stage-0 CI and one review through the external tool check it,
and that combination is also its fallback.

Status: this note records the design of the first pin. Later rule pull requests replaced decision 3
(the router is `required` since `pin-3`), decision 7 (the Codex CLI is the OpenAI reviewer's
subscription fallback since `pin-2`) and decision 9 (no fallback to the external tool while the
router is `required`); [self-hosting](../delivery/self-hosting.md) holds the current rules.

## Decisions

1. **Tag.** `pin-1`, an annotated tag on a commit of `main` whose required checks are green: the
   head of `main` when this pull request is final, which must contain the budget change of
   decision 8. The tag is pushed only after this pull request
   merges. Names of the form `pin-<n>` never match `v*`, so the release workflow (which triggers
   only on pushed `v*` tags) does not run, and CI does not run on tag pushes. The tag ruleset that
   blocks update and deletion of `refs/tags/v*` also covers `refs/tags/pin-*`, with no bypass
   actor; it is applied before the tag is pushed. A later pin is a new tag `pin-<n+1>` set by a rule
   pull request; no pin tag is moved or deleted.
2. **Pin record.** `temrax.pin.json` at the repository root: `schemaVersion`, `tag`, `commit` (full
   object id). Closed shape; anything else is refused.
3. **Stage plan.** The records live in `delivery.stages` of the repository's own
   `temrax.config.json` (the existing configuration contract: component, stage, date, evidence,
   decision); `docs/delivery/self-hosting.md` shows them as a table, and a test keeps both equal.
   The router enters as `observing`: for the next three own pull requests it is the only review
   route on trial, and every `result.json` (view, omissions, cost) is read; a defect sends reviews
   back to the external tool and lowers the stage by a rule pull request. `required` needs the
   owner's decision after the trial and is not part of this change.
4. **Review configuration.** The same root `temrax.config.json`: role `review-of-claude` (an OpenAI
   model over the Agents API) and `review-of-codex` (an Anthropic model over the Claude CLI), key
   names `TEMRAX_OPENAI_API_KEY` and `TEMRAX_ANTHROPIC_API_KEY`, route `api-first`, a job budget and
   a job time limit. The router reads it from the base commit through Git, never from the candidate.
5. **Tool checkout.** A separate clone of this repository at the pin, one folder per pin, outside
   every worktree; nobody commits there; dependencies installed with the frozen lockfile.
6. **Starter** `scripts/pinned-review.ts`, run from a checkout on `main`, never from a pull request
   worktree. Options are an allow-list: `--author claude|codex`, `--repository`, `--base`,
   `--candidate` (full ids), `--prompt-file`, `--out` (new folder), `--tool`, `--git`, `--claude`,
   `--check`. It refuses unless all of these hold:
   - the base is an ancestor of `refs/remotes/origin/main` and of the candidate;
   - its own source is byte-equal to `scripts/pinned-review.ts` at the base;
   - pin record and configuration are read at the base; the router's stage record is `observing` or
     `required`; every profile of the author's role is of the other provider, and that provider is
     `openai` or `anthropic`;
   - the tool checkout is not inside the candidate repository, is clean, its `HEAD` is the pinned
     commit, and the tag peels to that commit both locally and at `origin` (`ls-remote`): a moved,
     deleted or missing tag refuses.

   It then builds its own argument list for `temrax route` of the tool checkout: role by author,
   `--route api-first`, `--caller-provider` of the author, `--result` and `--answer` in `--out`,
   `--claude` only for the Codex author. It never passes `--codex`, `--launcher`, `--config-dir` or
   any caller-supplied argument. With `--check` it verifies and stops before any model call. It
   writes `starter.json` (pin, commits, role, argument list, exit code) next to `result.json`.

7. **No Codex CLI.** Without `--codex` the Codex adapter is not registered; an OpenAI attempt that
   would switch to the subscription stops instead. Enabling it is a later rule pull request after
   the Codex route is qualified.
8. **Budget.** `router.maxBudgetUsd` bounds the job, also inside an attempt. The router at
   `2248f81` checked it only between attempts, and the Agents API reports usage only when a turn
   ends, so one attempt could spend past it. A router change of its own (package M1.17a) comes
   before the pin: every API attempt receives the remaining budget and the model's highest catalog
   rates; the Agents API adapter bounds its turn (bytes of the context bound its input tokens, each
   step reads the context again, a fixed allowance per step for output it does not show) and
   cancels the turn before a step that would pass the remainder; the Claude CLI receives the lower
   of its own limit and the remainder; an unpriced model starts no API attempt. The job then stops
   with `budget_exceeded`. The router documentation names the two residuals (hidden output beyond
   the allowance, the final answer of the last step). The pin is set only after that change has
   merged, so the trial never runs without it.
9. **Fallback.** A refusal of the starter, a blocked job (CLI exit 2, 3 or 4) or a defect found in
   `result.json` sends that review to the external tool. The pull request names, per review round,
   the router used and, for a fallback, the starter record or the cause. Nothing falls back
   silently or automatically.

## Threat model

In scope: a starter that reads pin, plan or configuration from the pull request under review; a
tag that can move, be deleted or starts the release workflow; a review routed over the Codex CLI
before it is qualified; a silent fallback to the external tool without a record; a review whose
cost is not bounded by the configured budget; private content in the repository (host paths, user
or host names, identifiers). Out of scope (minor at most): the 0.1.0 release, npm and its
environment; later ladder steps; the Codex route itself.

## Proof

One real review through the pinned router on an already reviewed commit pair, compared with the
external tool's result for the same pair: verdict, findings per severity, cost per attempt, view
hash and omissions.
