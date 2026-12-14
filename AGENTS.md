# Temrax agent rules

This hand-written start text sets the procedure and project rules for all coding agents.
Client files add only their own settings. Changes here require a dedicated rule PR.
Keep this file within 800 words (`wc -w`, including Markdown).

## Language

Use English throughout the repository, including code, docs, commit messages, branch names,
pull requests, issues and reviews. Report to the owner in German. State identifiers
in files stay in English.

## Work in a worktree

- Use one worktree and one branch per package. Name the folder after the package and keep it
  outside the repository tree. Never develop in the main checkout. Keep it on `main`.
- Before the first commit, create `claude/<topic>` or `codex/<topic>`. Use the prefix of the
  client that opens the package.
- Before each worktree's first commit, run `git var GIT_AUTHOR_IDENT` and
  `git config --show-origin --get-all core.hooksPath`. Stop and report unless the author uses the
  configured `noreply` address and every `core.hooksPath` value points to the hooks set up
  for this checkout.
- Never bypass hooks with `--no-verify` or otherwise. Fix blocked commits and pushes.
- Set work aside in commits. Never use `git stash` because all worktrees share it.
- Merge `main` into your branch early. Never rebase a pushed branch or force push.
- Never read, print or copy `.env*` files, key or identity files, or anything under `.local/`.

## Local checks

```sh
pnpm install --frozen-lockfile
pnpm format:check
pnpm typecheck
pnpm test
```

`pnpm check` runs the last three. Use Node on `PATH` locally. CI runs Node 26 (reference)
and 24.12 (minimum).

- Follow [docs/clean-code.md](docs/clean-code.md). Use strict TypeScript with only erasable syntax.
- Run `node --test` directly on `.ts` sources without building. Tests write only inside their
  own temporary directories and never bind fixed ports.
- Pin each dependency to an exact version, check its licence and justify it in the PR.

## Delivery

1. **Claim.** Claim one delivery per draft pull request. Start the title with the package ID
   and complete the [package head](docs/delivery/contract-heads.md#claiming-a-package).
   In single-user mode the pull request records the order. Teams need an authorized version 2
   contract before work starts. Admission checks run when the pull request is ready.
2. **Build** with tests.
3. **Review and CI.** Use `review.required` at the base to decide which paths require review.
   For all other changes, CI and verification decide.
   - For each required review, choose a reviewer whose model family differs from every author's.
     Write the review contract and findings in English.
   - Fix blockers and majors. Allow at most one further round limited to those fixes.
     List minor findings in the PR without fixing them. Wording never warrants another round.
   - For protective functions (supervision end and abort, slots, router confinement and data
     release, schema readers) and enforcing tools (the review starter, hooks and required CI
     checks), include a counter-test with an independently written oracle.
4. **Submit to the merge queue** only when all conditions hold.
   - The PR is ready and has no conflict with `main`.
   - Both required admission checks (`ci-gate` and `queue-gate`) are green at this exact head.
   - Required reviews cover the expected base and current head with no open blocker or major.
   - The owner has decided every applicable reservation for this head.
   - Rule paths change only in a rule or tool PR containing nothing else.

   Submit that head through [the pinned launcher](docs/delivery/self-hosting.md#one-delivery)
   from the main checkout. Only teams supply a contract and confirm the selection. Never use `--admin`,
   `--auto` or `[skip ci]`. Watch the [`merge_group` run](docs/delivery/merge-queue.md#events)
   directly. Never rely on PR notifications. The queue merges by squash when all required
   checks pass. If one fails, the queue drops the PR. Push a fix and repeat step 4 for the new head.

5. **After the merge**, check [`main-audit.yml`](docs/delivery/merge-queue.md#jobs).
   If your merge breaks the audit, fix or revert within 60 minutes. Until then, only the repair
   may merge.

## Texts outside Git

Use `scripts/checked-gh.ts` for every GitHub write. Supply bodies from files. The command checks
public PRs, issues, comments and reviews before posting because Git hooks never see those texts.

Keep model names and co-author lines out of commits and platform texts.
Never include host paths, private names or secrets in any file, message or text.

## Owner reservations

Ask the owner before taking these actions.

- Spending beyond agreed reviews
- Publishing a release, tagging a release or changing visibility
- Raising or lowering a protection stage
- Using the emergency path
- Adopting code from another repository
- Changing a licence or adding a dependency whose licence is not clearly compatible with Apache-2.0
