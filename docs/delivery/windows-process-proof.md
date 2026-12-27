For maintainers of Temrax. You do not need this page to use it.

# Windows process supervision proof

**Native helper needed: yes.** A detached Windows console group can start successfully, yet a tree kill can return success while an orphan still holds the job's output pipe. Recovering the identity of the root process after a supervisor restart does not recover ownership of that orphan.

## Reproduce the observation

On 64-bit Windows, run `node scripts/windows-proof/run.ts`. The proof uses Node, Windows Script Host with WMI, `taskkill`, and the inbox .NET Framework compiler. The compiler builds a disposable console-event witness in the run's temporary directory. It participates only in the group-start test. The remaining cases use Node child processes. The Windows CI job runs the same command and prints the measurements as JSON.

The fixture has a root, a live branch with a grandchild, and a second branch that creates a detached child and then exits. The observer checks both parent chains through WMI before releasing the second branch. It retains the read end of the output pipe across both supervisor lifetimes. The per-run process marker and cooperative exit files belong to the test oracle. They are unavailable to an ordinary supervisor managing arbitrary programs.

## Observations

Local Windows build `10.0.26300`, Node `v24.14.0`. The [hosted Windows run](https://github.com/temrax/temrax/actions/runs/46486160671/job/142086174064) used `windows-latest`, Windows build `10.0.26100` and Node `v26.13.1`. Both environments produced the observations below. Each duration is wall time for that stage, including setup and operating-system queries.

| Capability                     |   Local |  Hosted | Result and observation                                                                                                                                                                                      |
| ------------------------------ | ------: | ------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start in a separate group      |  685 ms | 5462 ms | Yes. A separate sender attached to the private console. Its first CTRL_BREAK reached the addressed group leader and its child. Its second event reached only the sender in its own group.                   |
| Cancel the entire tree         |  677 ms |  323 ms | No. After a successful tree kill, WMI showed the root, branch and grandchild gone. The orphan retained its original PID and creation time.                                                                  |
| Confirm the end                |  300 ms |  205 ms | Conditional. The observer received a new write from the orphan after cancellation. EOF arrived only after the last writer was released, at which point no fixture remained in WMI.                          |
| Recover identity after restart | 1164 ms |  969 ms | Root only. A fresh supervisor matched a persisted PID and creation time to the living root and rejected a different birth time. The observer independently saw the same root and orphan across the restart. |

## Implications for M1

Persist the creation time with the PID when identifying a single process. Targeted control events require a shared console. The test sender explicitly attaches to it. The orphan in the cancellation case starts detached and has a separate group. Reliable cancellation and recovery of the entire job require durable containment of descendants. Evaluate a Windows Job Object with controlled breakaway and a lifetime that spans supervisor restart. Keep the end state unconfirmed and block replacement while membership or inherited-pipe completion is unknown. The pipe reader in this experiment survives independently of the supervisors. A restarted supervisor cannot infer EOF from a saved PID.
