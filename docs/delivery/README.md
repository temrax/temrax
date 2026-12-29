# Delivery documentation

## For users

Start here if you use Temrax in your own repository:

- [When the first check stops](first-check.md) — the ten most common first-hour stops and their
  exact fixes.
- [What Temrax needs and what it does](needs.md) — prerequisites, programs started, network
  endpoints, local folders, and security review notes.
- [When setup or delivery stops](when-it-stops.md) — what to check when `temrax init` or
  `temrax deliver` stops, and how to read delivery outcomes (`merged`, `enqueued`, `verified`).
- [Criteria and Verified](criteria.md) — how to name criteria, report values from tests, and read
  `Verified` vs `Checks passed, proof open`.
- [Plan a larger request](plan-a-larger-request.md) — turning a broad request into milestones and
  packages in `docs/plan/` with `temrax-spec`, `temrax-define`, and `temrax-ship`.
- [What a green delivery establishes](guarantees.md) — what Temrax checks before merging, platform
  evidence, and what it does not promise.
- [Open gaps](gaps.md) — known limits across languages, platforms, reviews, and large
  repositories.
- [Real-world project trials](real-projects.md) — open-source repositories tested end-to-end with
  Temrax, including the ones that failed and why.
- [Temrax with your merge queue](your-merge-queue.md) — using `temrax deliver` with a GitHub merge
  queue and your own CI.
- [Compatibility from Temrax 1.0](compatibility.md) — which CLI commands, config keys, and JSON
  records stay stable across 1.x.
- [Remove Temrax from a project](remove.md) — step-by-step removal of setup files, local refs, and
  `~/.temrax`.
- [Required workflow check on GitHub](team.md) — server-side `github.com` workflow verification
  with `temrax init --team`, `temrax team checkout`, `temrax team check`, and `temrax doctor`
  (`team.check`).
- [Using Temrax on other Git hosts and GitHub Enterprise](other-hosts.md) — single-user setup,
  verification, observation, UI, and delivery on GitLab, Bitbucket, Gitea, self-hosted Git, and
  GitHub Enterprise (verified against recorded answers).

## For maintainers

Every other page in this folder is a maintainer runbook, internal test procedure, or engineering
proof record for developing Temrax itself — including [workspace package boundaries](package-boundaries.md),
[repository checks](scaffold-evidence.md), [mechanics replay](mechanics-replay.md),
[Windows process supervision proof](windows-process-proof.md), and
[Windows FFI keeper prototype proof](windows-ffi-keeper-proof.md). You do not need them to use Temrax.
