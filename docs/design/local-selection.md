# Running selected tests in WSL

`node scripts/ci/local-selection.ts --wsl <distribution>` replaces the manual Linux run
before queueing. The [host selection](../delivery/merge-queue.md#local-selection-before-queueing)
gets first choice. From its remainder, take a test in `packages/<name>/test/` only if the
diff touches that package, and one in `scripts/test/` only if the diff touches `scripts/`.
Both sides of a rename count. Even a whole-suite selection gives a docs-only change no WSL
work. Without the option the host command and its output stay the same.

The command sends Git objects for the resolved head and its tree to a temporary repository
in the distribution. A real index lets tests inspect tracked files. The command checks
the host workspace links against the committed manifests and recreates them between
packages in the temporary checkout. Setup installs nothing, runs no package manager
and needs no network access. Tests run with the distribution user's rights, a temporary
directory and a fixed Linux tool path.

The checkout normally lacks the native Linux TypeScript compiler. If its platform
package or binary is missing, the command names the package and leaves the router README
example, the dependency direction checks and the stack-node compiler checks to CI.
The packed consumer test always stays in CI because it runs npm and pnpm.

The distribution needs Node, Git and standard Linux utilities including GNU `timeout`.
The command leaves the workflow's pytest and Docker integrations to CI. The hook tests need `gitleaks`
on the Linux path and the review starter test needs `/usr/bin/gh`. A missing tool
keeps its test in CI with the reason shown. Up to three files run at once and share a
ten-minute limit. The summary gives the WSL duration and either part can fail the command.
The merge group still runs the complete CI plan.
