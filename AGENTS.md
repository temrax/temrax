# Temrax agent rules

Project rules take precedence. Change this file only in a dedicated rule PR.
Limit including Markdown is 800 words.

Use English in Git and on GitHub. Report to the owner in German. Omit model names and co-author lines
from commits and platform texts. Never include private names, secrets or host paths.
Never read, print or copy `.env*`, key or identity files, `auth.json` or anything under `.local/`.

## Project work

- Keep the main checkout on `main`. Name outside worktrees after packages.
  Branch by opening client with `claude/<topic>`, `codex/<topic>` or `antigravity/<topic>`.
  Use only Google models for Temrax in Antigravity.
- Before each worktree's first commit run `git var GIT_AUTHOR_IDENT` and
  `git config --show-origin --get-all core.hooksPath`. Stop and report unless the configured
  noreply address and every hook path match this checkout.
- Merge main early. Commit unfinished work. Never stash, bypass hooks, rebase pushed branches
  or force push.
- Use Node on PATH, `pnpm install --frozen-lockfile`, `pnpm format:check`, `pnpm typecheck`
  and `node --test` on affected sources. Follow [clean code](docs/clean-code.md) and strict
  erasable TypeScript. Tests use private temporary directories and no fixed ports.
  Pin exact dependencies, check Apache-2.0 compatibility and justify additions.

## Project delivery

- Use `scripts/checked-gh.ts` for every GitHub write. Supply bodies from files.
  Keep the template's measurement line. Separate rule, tool and product changes.
- For paths in the base's `qa.required`, run the pinned `temrax qa` on the draft before
  building. Test against its expected values and justify any deviations in the pull request.
- From clean main use [pinned launchers](docs/delivery/self-hosting.md#one-delivery)
  instead of direct commands. Run `scripts/pinned-review.ts` only when required.
  Leave minors unfixed. Allow one follow-up at most, never for wording.
- Submit through `scripts/pinned-gate.ts` only for a ready, conflict-free head with green
  `ci-gate` and `queue-gate`, required reviews covering that base and head, and all applicable
  owner decisions. Every gate reason blocks. Never use `--admin`, `--auto` or `[skip ci]`.
- Watch `merge_group` directly. Diagnose drops. Check [main-audit.yml](docs/delivery/merge-queue.md#jobs)
  after merging. On failure only the repair or revert may land. Restore within 60 minutes.

<!-- prettier-ignore-start -->

<!-- temrax:start -->
## SHIP

Work on one delivery in a separate Git worktree and branch. Keep the main checkout clean.
Open a draft pull request with the package ID first in the title. For one user, the pull
request is the order. In a team, start with the authorized contract.

State who needs the change and how to tell it works. Check existing behavior first.
Test a refusal and the matching valid case. For a protective function, derive the expected
answer independently. Make the smallest change that satisfies the order. Run the affected
tests. Keep credentials, private files and host paths out of changes and public messages.

When ready, push the branch and mark the pull request ready. Read `review.required` on the
base. For each required review, use `temrax review run` with a fresh read-only reviewer from
a different family than the authors. Fix blockers and majors. Limit any follow-up to those
fixes. List minors in the pull request. Obtain any required acceptance for this head.

For one user, fetch the current base and head. Without a queue, include the current base in
the branch and target the same repository's unprotected default branch `main`.
On GitHub, run

```sh
temrax gate --vcs github --repository <checkout> --repository-name <owner/repo> --pull-request <number> --gh <absolute-path>
```

The gate verifies the proposed merge in a clean worktree. If tests need installed tools,
install the project's locked dependencies in the clean head checkout first. Run
`temrax verify run --repository <checkout> --base <base>` there, then append
`--green <digest>` to the gate command using the passed run's green digest.
Teams follow the configured approval and queue rules.
Stop on any refusal. If the base or head changes, refresh both and verify again.
Watch the merge and the checks on main. Fix or revert a broken delivery before shipping more.

## Owner decisions

Ask before spending beyond the agreed budget, releasing, tagging, changing visibility or
protection stages, using an emergency path, adopting outside code or changing a licence.
Ask before adding a dependency unless its licence is clearly compatible. Never bypass checks.

## SPEC

For a broad request, start with the intended outcome and the existing work at a named base.
List each package's ID, user, usable result, acceptance check, prerequisite, source and
boundary or open decision. Account for every promise through a package, demonstrated
behavior or a visible remainder. For “all”, name the set, coverage, exceptions and remaining
work. Recommend the first usable delivery or explain what blocks it. Clarify intent before
changing scope.

## DEFINE

For a public contract or a protective function, write the observable acceptance in the draft
before building. Include the refusal and its valid counterpart. Start here directly when the
order is already clear.
<!-- temrax:end -->

<!-- prettier-ignore-end -->
