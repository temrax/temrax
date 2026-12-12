# Temrax agent rules

Hand-written start text for every coding agent in this repository. It is the procedure layer and
the project rules; client files only add their own settings. A change to this file is a rule PR of
its own.

## Language

- Everything stored in the repository is English: code, docs, commit messages, branch names, pull
  request, issue and review texts.
- The owner's language is German. Reports to the owner are written in it; state identifiers stay
  English in files.

## Work in a worktree

- One package, one worktree, one branch. Worktrees live outside the repository tree, in a folder
  named after the package.
- Create the branch before the first commit: `claude/<topic>` or `codex/<topic>`, after the client
  that opens the package.
- Nobody develops in the main checkout; it stays on `main`.
- Before the first commit in a worktree, run `git var GIT_AUTHOR_IDENT` and
  `git config --show-origin --get-all core.hooksPath`. The author must be the configured `noreply`
  address, and every `core.hooksPath` value must point to the hooks set up for this checkout. If
  either is wrong, stop and report.
- Never skip a hook (`--no-verify` and similar). A blocked commit or push is fixed, not bypassed.
- Never use `git stash`: the stash list is shared by every worktree. Set work aside in a commit.
- Merge `main` into the branch early; never rebase a pushed branch, never force push.
- Never read, print or copy `.env*` files, key or identity files, or anything under `.local/`.

## Local checks

```sh
pnpm install --frozen-lockfile
pnpm format:check
pnpm typecheck
pnpm test
```

`pnpm check` runs the last three. Node 26 is the reference line and 24.12 the lowest supported
version; local runs use the Node on `PATH`, and CI runs both lines.

- TypeScript is strict and uses erasable syntax only; tests run on the `.ts` sources with
  `node --test`, without a build.
- Tests write files only below a temporary folder of their own and never bind a fixed port.
- Every dependency is pinned to an exact version, its licence is checked, and the pull request
  states why it is needed.
- Source code follows [docs/clean-code.md](docs/clean-code.md).

## Delivery

1. **Claim.** Open a draft pull request from the template (CI runs once it is marked ready). Its
   title starts with the package ID, which the observer reads from the merge subject. Its package
   head names the order, the requirements the package serves, the acceptance evidence, whether a
   protective function is touched, and the open architecture points the package closes.
   One delivery package per pull request; its authorized version-2 contract head exists before the
   work starts ([contract heads](docs/delivery/contract-heads.md)).
2. **Build** with tests.
3. **Review and CI.** The review effort follows the risk of the change. A review comes from a
   model family other than every author of the package, at the commit pair, with an English
   contract and English findings. Minor findings are listed in the pull request, not fixed.
   - Tests, docs, other scripts and CI changes outside the shipped packages: no review; CI decides.
   - Product code: one review and one round. Blockers and majors are fixed, then the pull request
     merges on green CI. A second review only when the maintainer asks for it.
   - Protective functions (supervision end and abort, slots, router confinement and data release,
     schema readers) and the tooling that enforces these rules (the review starter, the hooks and
     the required CI checks) need one review, at most one narrow round over the fixes, and a
     counter-test with an independently written oracle. A second review only when the maintainer
     asks for it.
4. **Submit to the merge queue** only when all conditions hold.
   - The PR is ready and has no conflict with `main`.
   - `node scripts/ci/local-selection.ts` passed on its head in a clean worktree.
   - Both required PR admission checks (`ci-gate` and `queue-gate`) are green at that exact head.
   - Required reviews cover the expected base and current head with no open blocker or major.
   - The owner has decided every applicable reservation for this head.
   - Rule paths change only in a rule or tool PR containing nothing else.

   From the main checkout, submit that head through `scripts/pinned-gate.ts`. Never use `--admin`,
   `--auto` or `[skip ci]`.

   Watch the `merge_group` run itself, the first CI run to test the change. The queue merges by
   squash when all required checks pass. If one fails, the queue drops the PR. Do not rely on a
   PR notification. Push a fix and repeat step 4 for the new head.

5. **After the merge**, check `main-audit.yml`. On every push to `main` it scans the full history
   with gitleaks and the hooks' general search list. It verifies that only the queue can merge
   into `main`. `ci.yml` has no push trigger. If your merge turns the audit red, fix or revert
   within 60 minutes. Until then, only the repair may merge.

Every pull request carries the measurement line of the template.

## Texts outside Git

Agents must use `scripts/checked-gh.ts` for all GitHub writes. It checks public pull request,
issue, comment and review texts before posting them. Git hooks never see these texts.
Supply bodies from files.

- No model name and no co-author line in commits or platform texts.
- No host path, private name or secret in any file, message or text.

## Owner reservations

Ask the owner before: publishing, tagging, releasing or changing visibility; spending money beyond
the agreed reviews; any change to rules, stages, the role matrix or the pin; deviating from a
decision the owner confirmed; using the emergency path; adopting code from another repository;
adding a dependency whose licence is not clearly compatible with Apache-2.0.
