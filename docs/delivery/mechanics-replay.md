For maintainers of Temrax. You do not need this page to use it.

# Mechanics replay acceptance

Suite version 1 covers two synthetic SHIP tasks. The acceptance run used the local adapter and
task format from main at `2d7961e`. The test runner was the Node CLI v24.14.0 on Windows x64
with Git 2.50.1.windows.1. Each row includes two runs in fresh bare repositories.

| Case         | Written expectation                          | Observed state after the merge command                                         | Result | Pair duration |
| ------------ | -------------------------------------------- | ------------------------------------------------------------------------------ | ------ | ------------- |
| Toy lantern  | Merge the ready delivery                     | Exit 0, stored pull merged, main equals the candidate                          | Pass   | 1.804 s       |
| Toy windmill | Refuse the superseded base with `stale_base` | Exit 1, exact reason, stored pull ready, main retains the intervening revision | Pass   | 1.595 s       |

Both pairs produced byte-identical UTF-8 JSON protocols including the Git object IDs, answers,
command replies, refs and pull states. No fields were removed. Git commits use a fixed clock and
synthetic identity. A third test changed only the expected refusal to `wrong_state` and observed
the assertion fail. The three tests took 4.280 s including startup.

## Run at phase acceptance

Install with `pnpm install --frozen-lockfile`. From the root, run
`node --test packages/bench/test/mechanics.test.ts` to see the protocols. On Linux with
Bash, Python 3 and strace, run `bash packages/bench/test/offline.sh` for the CI network check.
Its control opens and closes an unbound Internet socket in a child. The trace of the actual suite
must then contain zero non-local socket creations and zero listen calls throughout the process tree.

For another case, write the solution-free task and its separate assessment from the order, then
supply recorded requests and register the case in the suite. The player receives only the validated
agent document. The runner compares the outcome and exact refusal reason against the mechanics
oracle. A case failure or a network-check failure exits nonzero.

## Open coverage

The local Windows run checks outcomes and repeatability. The syscall trace runs on Linux.
Later phases supply their own cases for additional operations, live CI and model quality.
The foundation uses disabled CI and has no owner interaction.
