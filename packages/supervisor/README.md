# @temrax/supervisor

Cross-platform process-tree supervisor for [`temrax`](https://www.npmjs.com/package/temrax). **Install `temrax`, not this package directly.**

`@temrax/supervisor` runs test commands and coding-agent CLIs inside OS-level process containers so Temrax can wait for every child process to exit, stream output safely, cancel stuck process trees and detect orphaned runs across restarts.

## Platforms

- **Linux and WSL2 (`@temrax/supervisor/posix`):** ships static musl keepers for `x64` and `arm64` using procfs and subreaper support (WSL2 requires Windows interop disabled).
- **macOS (`@temrax/supervisor/posix`):** uses the optional platform packages `@temrax/keeper-darwin-arm64` / `@temrax/keeper-darwin-x64` with one-shot user `launchd` jobs.
- **Windows x64 (`@temrax/supervisor/windows`):** uses the optional platform package `@temrax/keeper-win32-x64` (`keeper.py` on the pinned CPython embeddable runtime) with Windows Job Objects.
- **Host entry (`@temrax/supervisor/host`):** selects the active platform's supervisor (`start`, `inspect`, `cancel`, `reap`, `recover`) and exposes OS process-identity probes (`identityProbe`).

How it works inside: [`docs/packages/supervisor.md`](https://github.com/temrax/temrax/blob/main/docs/packages/supervisor.md).

Documentation: [Linux/WSL job containment](https://github.com/temrax/temrax/blob/main/docs/delivery/posix-job-containment.md) · [Windows job containment](https://github.com/temrax/temrax/blob/main/docs/delivery/windows-job-containment.md) · [macOS process notes](https://github.com/temrax/temrax/blob/main/docs/delivery/macos-process-proof.md) · [temrax on GitHub](https://github.com/temrax/temrax#readme) · License: Apache-2.0.
