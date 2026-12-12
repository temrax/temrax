# Running selected tests in WSL

`node scripts/ci/local-selection.ts --wsl <distribution>` replaces the manual Linux run
before queueing. The [host selection](../delivery/merge-queue.md#local-selection-before-queueing)
gets first choice. From its remainder, take a test in `packages/<name>/test/` only if the
diff touches that package, and one in `scripts/test/` only if the diff touches `scripts/`.
Both sides of a rename count. Even a whole-suite selection gives a docs-only change no WSL
work. Without the option the host command and its output stay the same.

The command sends Git objects for the resolved head and its tree to a temporary repository
in the distribution. A real index lets tests inspect tracked files. The frozen install in
the original checkout supplies the workspace links. Recreate those links between the
committed packages in Linux so no import points back into the Windows worktree. Run with
a fresh home, temporary directory and Linux tool path. This runs trusted branch code with
the distribution user's rights.

The command installs nothing. It leaves the workflow's pytest and Docker integrations,
the tests requiring the native Linux TypeScript installation and any hook tests missing
gitleaks to CI, with a reason per file. Run up to three files at once, time the WSL part
and count a failed or timed-out file against the command even when the host passed.
The merge group still runs the complete CI plan.
