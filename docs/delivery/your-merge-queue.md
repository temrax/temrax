# Temrax with your merge queue

`temrax deliver` works with a GitHub merge queue in every language, also with your own
[test command](../design/test-commands.md). It runs the tests on your computer, lets the gate judge
the change and puts exactly the verified commit into the queue. A red test puts nothing into it. The
answer is `enqueued`. GitHub merges the change once the queue is done with it.

GitHub offers the queue for public repositories of an organization, and for private ones with
Enterprise Cloud.

**Your branch must contain the current main.** Otherwise `deliver` stops with `base_changed`. Merge
main into your branch, push it and run `temrax deliver` again.

**In the queue your own CI decides.** The queue combines your change with those ahead of it.
Require a workflow on `merge_group` to test that combination. You can use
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

Temrax also has a [server check](../design/queue-gate.md) that judges inside the queue.
The [team governance setup](github-team.md) requires that check. It cannot run project test
commands. The separate `teamCheck` workflow runs them with `operation.mode` set to `single-user`.
