# 0012 VCS and CI adapters

## Status

The owner confirmed decision 1 and the platform selection in 3. The rest of decision 3 and decisions 2 and 4–8 establish the adapter design.

## Context

Projects need independent choices of hosting platform and CI. Concurrent team merges must serialize even on a platform without a merge queue.

## Decision

1. Make the platform configurable, including GitHub, GitLab, Bitbucket and others.
2. Configure VCS and CI separately. VCS covers repository, PR or MR, comments, checks, required check, merge, merge queue and accounts. CI covers dispatch, results, artifacts and concurrency.
3. Version 1 ships GitHub with GitHub Actions and `vcs-local`. GitLab and Bitbucket follow. Version 1 provides complete VCS and CI interfaces, capability matrices and its own serialization path tested at the bench without a queue.
4. The platform matrix covers queue, required check, check status with SHA, draft status and code-owner approval. For a missing capability, name the substitute or report `blocked`. `temrax doctor` checks the capabilities against configuration.
5. Use a platform merge queue where available. Otherwise serialize with a Git ref lock acquired by `compareAndSet`, a branch containing current main, and a green gate on the merge tree.
6. The alternative merge path publishes only with protected write rights making the gate job the sole writer to main, and a conditional target-branch update binding the tested merge tree to expected base and PR head. A change of base or head, or loss of the lock, invalidates approval. Team mode blocks where the platform cannot enforce this.
7. `vcs-local` gives the bench a bare repository, a file representing a PR, a merge command and local or disabled CI. It stays single-user while emulating team cases with and without a queue.
8. Claim work with a draft PR. On platforms without draft status use the title prefix or label designated in the capability matrix.

## Consequences

Version 1 includes the concurrency test for the alternative merge path. The local adapter establishes the first VCS boundary before P1. The GitHub adapter covers the queue, required checks, approvers and registers from issues or PRs. Report bound verdicts through VCS.

Delivery packages choose operations and data formats, CI template variables and the dispatch contract. Public organization repositories support the GitHub queue, personal repositories do not. Verify private-plan availability and check-run permissions. Check Bitbucket capabilities before implementation. Estimate GitLab and Bitbucket separately after version 1.
