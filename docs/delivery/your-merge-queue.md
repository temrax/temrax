# Temrax with your merge queue

First set up your repository on its default branch with `npx temrax init` (and commit and push the
setup files). `temrax deliver` then works with a GitHub merge queue in every language, also with
your own [test command](../design/test-commands.md). It runs the configured tests on your computer, compares any named criteria against reported
values and lets the gate judge the change. By default it submits the checked commit. If you
[reserve the merge](configuration-contract.md#reserve-the-merge-for-the-owner), Temrax leaves
submission to you and shows the pull request link instead. A red test or
differing criterion value puts nothing into it. A successful submission returns `enqueued`. GitHub merges the change
once the queue and your CI checks pass. A queued change counts as **Verified** only when it lands
alone at the exact head and tree Temrax observed (and without an unrecorded required review); if
the queue combines it with other pull requests, the combined tree was not observed locally and
shows as **Checks passed, proof open**. This queue path has been verified against a stand-in for GitHub and not yet on a real
GitHub merge queue.

GitHub offers the queue for public repositories of an organization, and for private ones with
Enterprise Cloud.

**Your branch must contain the current main.** Otherwise `deliver` stops with `base_changed`. Merge
main into your branch, push it and run `temrax deliver` again.

**In the queue your own CI decides.** The queue combines your change with those ahead of it.
Require a workflow on `merge_group` to test that combination. If your project requires reviews
with criteria, fetch full Git history in your queue workflow (`fetch-depth: 0`): a shallow clone
cannot verify the criteria commits and marks approvals `unknown`. You can use
[`temrax team check`](../../packages/cli/README.md#temrax-team-checkout-and-temrax-team-check)
in a required workflow from main or run the project command directly. Here is a Maven example.

```yaml
name: tests
on:
  pull_request:
  merge_group:
permissions:
  contents: read
jobs:
  tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-java@v6
        with:
          distribution: temurin
          java-version: '21'
      - run: mvn --batch-mode --no-transfer-progress clean verify
```

For another language replace the last two steps with its setup action and the test command from your
`temrax.config.json`. Then add `tests` to the required checks of main.

If a check fails, GitHub takes the change out of the queue. Fix it on the branch and deliver again.

Temrax also has a [server check](../design/queue-gate.md) that judges inside the queue for plain
Node.js and Python projects (exercised internally in the
[maintainer two-developer queue procedure](github-team.md)). It does not run custom project test
commands yet. The separate `teamCheck` workflow runs project commands with `operation.mode` set to
`single-user`.
