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
     schema readers) and the tooling that enforces these rules (the review starter, the GitHub
     guard, the hooks and the required checks of CI): one review, at most one narrow round over the
     fixes, and a counter-test with an independently written oracle. A second review only when the maintainer asks for it.
4. **Merge** as squash, by the delivering agent, when all of these hold: the pull request has no
   conflict with `main`; the required checks are green at exactly that head; where a review is
   required, it covers the expected base and the current head with no open blocker or major
   finding; every owner reservation the change touches is decided; rule paths change only in a
   rule or tool pull request that contains nothing else. Never use `--admin`, `--auto` or
   `[skip ci]`.
5. **After the merge** CI runs on `main`. If the merge turned it red, fix or revert within 60
   minutes; until then only the fix merges.

Every pull request carries the measurement line of the template.

## Texts outside Git

Pull request, issue, comment and review texts are public and no Git hook sees them. Check each one
with the project's text check before sending it, and send bodies from a file.

- No model name and no co-author line in commits or platform texts.
- No host path, private name or secret in any file, message or text.

## Owner reservations

Ask the owner before: publishing, tagging, releasing or changing visibility; spending money beyond
the agreed reviews; any change to rules, stages, the role matrix or the pin; deviating from a
decision the owner confirmed; using the emergency path; adopting code from another repository;
adding a dependency whose licence is not clearly compatible with Apache-2.0.
