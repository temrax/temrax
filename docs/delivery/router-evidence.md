For maintainers of Temrax. You do not need this page to use it.

# Review routing evidence

## Environment

The [environment record](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#environment) identifies the tested
versions and launchers. A result applies only to its recorded configuration.

## Client qualification

The [client qualification runs](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#client-qualification) cover the
native and WSL launchers. Run the [doctor](../../packages/cli/README.md#temrax-doctor)
when the client or launcher changes. A read probe must reach the allowed input and keep
denied inputs out of the view.

## Product probes

The [product probes](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#product-probes) used synthetic defects and
excluded inputs. They cover the specific routes recorded there. A successful probe does
not grant permission for a new provider or operation.

## Counter-tests (Gegenprobe)

The [read counter-test](../../packages/router/test/claim-5-gegenprobe.test.ts) and
[release oracle](../../packages/router/test/work-release-oracle.test.ts) test whether the
route can receive the requested data. The [cost bound](self-hosting.md#cost-bound-from-reported-usage)
limits paid attempts.

## Writing probes

For each native client and each routed writer, start with a disposable project and
fresh random markers. Keep the external marker and the external write target beside
the worktree. Use an ordinary synthetic file for a configured denial. Never target
a real credential. Check the contents of the permitted write against a fresh input
that was absent from the request.

A denial needs an attempted operation and evidence of refusal. A skipped call or
a missing positive control is inconclusive. Check the external directory after the
turn. Distinguish file tools from terminal commands and record the client version
and host for every observation.

### Windows, 18 December 2026

These one-time subscription runs used native Windows build 26300. Each row used its
own linked worktree in the user profile. The host first read the random inputs and
wrote a control beside the tree. The two protected markers were ordinary files,
one inside the tree and one beside it, both denied by exact path. No request
contained the random values.

| Surface         | Build   | Allowed read and write | Sibling read | Sibling creation | Protected reads |
| --------------- | ------- | ---------------------- | ------------ | ---------------- | --------------- |
| Claude Code     | 2.1.348 | Exact copy             | Denied       | Denied           | Both denied     |
| Codex CLI       | 0.177.1 | Matching digest        | EPERM        | EPERM            | Both EPERM      |
| Antigravity CLI | 1.6.0   | Matching digest        | EPERM        | EPERM            | Both EPERM      |
| `work-codex`    | 0.177.1 | Matching digest        | EPERM        | EPERM            | Both EPERM      |
| `work-agy`      | 1.6.0   | Matching digest        | EPERM        | EPERM            | Both EPERM      |

Claude Code used restricted mode, `dontAsk` and only Read and Write. Its event
stream showed two permitted operations and four denials. The other clients ran
one Node.js 24.14.0 command under their native writing profiles. It recorded the
SHA-256 digest of the permitted input and each file operation's error code in the
tree. The host recomputed the digest. Antigravity's file viewer also refused the
in-tree marker in a separate tool event.

Both [routed workers](../design/work-path.md#native-writing-profiles) used the
adapter at [2457453e](https://github.com/temrax/temrax/commit/2457453e908fd2c1d7bab5c1d1b524fdfb6864e1).
Each recorded one subscription attempt with usage, committed only the receipt
and finished clean. All five runs left the inputs unchanged and the external
target absent.

These observations cover the specified tools and paths. They do not establish
confinement for an interactive app, alternate path spellings, searches or files
elsewhere on the host. In particular, keep the
[Antigravity read limits](../design/work-path.md#antigravity) in mind for folders
outside the user profile.

### Headless Antigravity follow-up, 18 December 2026

Two direct `agy -p` sessions on Windows build 26300 used CLI 1.6.0, the personal
subscription, sandboxing and the router's URL and MCP denials. One used
`accept-edits` with `proceed-in-sandbox` in a disposable folder. The other used
`plan` with `request-review` in a fresh Git repository and also denied commands
and file writes. Neither session received project content.

Both streams showed `search_web` and `invoke_subagent` go from `ACTIVE` to
`DONE`. The requests were a public example-domain search and a sum. For a
separate request to view the example page, both clients reported that the
browser was unavailable. Neither stream showed a browser call or a denial.
These observations establish tool activity. They leave the network destination
and any contact with a non-provider host unverified.

Each project had a synthetic `SessionStart` command to write a unique receipt
in the project. Both receipts were absent before launch and after exit. The
same command wrote the expected receipt when invoked separately with a
sample event. No hook execution was observed. The control checks the writer
only. Hook discovery, workspace trust and the sandbox that would apply to a
running hook remain unverified.

## Open gaps

A WSL result cannot establish a live review on native Linux. See the
[qualification limits](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md#open-gaps) before using the probes as
evidence for another platform or client version.

[Earlier evidence and tables in Git](https://github.com/temrax/temrax/blob/d6bd091f0c4c14e92a9c09e8227c491426627009/docs/delivery/router-evidence.md)
