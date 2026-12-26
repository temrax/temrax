# 0017 Platform scope, lifecycle guarantees and normal installation

## Status

Accepted. The owner confirmed the target matrix in decisions 1–4 and decisions 8, 9, 10 and 13, each
in the form the architect recommended; the options considered stand under Consequences. Decisions
11 and 12 restate the owner's product goal. The other decisions establish the platform design.

The owner amended the Windows helper of decisions 12, 13 and 18 on 2026-12-06; see the paragraph
"Amendment of 2026-12-06" at the end of Consequences, before the options considered.

The owner amended decisions 8 and 10 on 2026-12-21; each amendment stands in its decision.

## Context

Temrax must be usable by developers on Windows, Linux and macOS. The implementation inside may differ
by platform. Process supervision (record 0007) needs a native helper per kernel: a Job Object helper
on Windows and a subreaper keeper on Linux. Earlier builds compiled helpers on first use
with the .NET Framework compiler and `cc`. On a Windows 11 host with Smart App Control
enforced, some freshly compiled unsigned helpers were blocked. The supervisor failed closed and
reports such a failure as `helper_start_failed` or `policy_blocked`. Under App Control for Business
the outcome depends on the organization's policy. The original supervisor refused macOS. A bounded
[macOS proof](../../delivery/macos-process-proof.md) found a mechanism that met the contract on
hosted Apple Silicon and Intel runners. Record 0010 distributes JavaScript and declarations and
names best-effort macOS support. Record 0009 does not cover executing shipped native code.

## Decision

### Platform scope

1. Version 1 targets the environments in the table. Status values: `qualified` (claim 9 evidence
   recorded there), implemented (code available, qualification incomplete), refused
   (refused before reservation with the named reason) and unknown. Environments outside the table
   are not targets. No release names them qualified.

<!-- prettier-ignore -->
| Environment | Architecture | Version 1 | Process evidence and current limits |
| --- | --- | --- | --- |
| Windows 11 | x64 | Target | Earlier supervision evidence. The shipped keeper uses a pinned Python runtime. Application control qualification remains open. |
| Windows Server 2025 | x64 | CI host; its evidence counts for Windows x64 | Hosted supervision and [packaged installation](../../delivery/releasing.md#windows-install-proof) checks. |
| Windows 11 and Server | arm64 | Not in version 1: refused with a named reason (decision 2) | refused for arm64 Node (`unsupported-windows-slot`); x64 Node under emulation is not refused yet and untested |
| Linux | x64 | Target | Hosted supervision evidence. The package ships a static keeper. |
| Linux | arm64 | Target, qualified on a hosted arm64 runner | implemented |
| WSL2 with Windows interop disabled | x64 | Target | Local supervision evidence with interop disabled. |
| WSL2 with Windows interop enabled (its default) | any | Not a target | refused (`unsupported-wsl-interop`) |
| WSL1 | any | Not a target | refused (`unsupported-wsl-version`) |
| Linux container (Docker, Podman) | x64, arm64 | Target as a Linux environment with the prerequisites of decision 4 | unknown |
| macOS 26 | arm64 (Apple Silicon) | Target | Implemented. Hosted proof passed. Standard-account and desktop evidence remain open. |
| macOS 26 | x64 (Intel) | Best effort (decision 3) | Implemented. Hosted proof passed. Full qualification remains open. |
| macOS 15, the previous major version | arm64 | Measured on a hosted runner (decision 8) | The hosted check counts as the measurement. It ran with system integrity protection disabled. |

2. Windows on arm64 is refused before reservation with a named reason until a later record adds
   it. The refusal also covers x64 Node under emulation: the supervisor runs no x64 helper there.
3. Best effort for macOS on Intel means: the same mechanism and keeper ship, and CI runs them while
   a hosted Intel runner exists. A release names Intel qualified only with the evidence of the
   Apple Silicon row. A missing runner or a failing Intel case does not block a release, which then
   lists Intel as a gap.
4. A Linux container is a Linux environment. The Linux supervisor runs inside it under the same
   contract. Prerequisites: procfs with per-task children lists, the boot ID, a `binfmt_misc`
   directory below procfs, subreaper support, and a helper store and job directory on a file system
   without `noexec`. The container's boot ID is the host's. Stopping the container is keeper loss,
   so its jobs stay `unconfirmed`. A missing prerequisite refuses before reservation.

### Lifecycle guarantee per environment

5. Every environment keeps the claim 9 contract unchanged. Confirm an end only with sufficient
   proof. Otherwise report `unconfirmed` and start no replacement (record 0007, decision 3;
   REQ-SUP-002). No environment promises more. The contract does not promise that no process
   survives every failure; an `unconfirmed` end costs availability, never a false green.
6. Each environment's mechanism, documented limits and qualifying evidence are in the table. In
   every environment deliberate interference by the workload, privilege separation and multi-user
   hosts stay outside the contract.

<!-- prettier-ignore -->
| Environment | Mechanism and confirmed end | After helper loss | Documented limits | Evidence before it counts as qualified |
| --- | --- | --- | --- | --- |
| Windows x64 | Named Job Object assigned at birth, kill-on-close; end on `JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO` and EOF of the output pipe ([note](../../delivery/windows-job-containment.md)) | `crash-cleanup` requires a gone root if recorded and an absent or verified empty job. In normal use cleanup relies on kill-on-close. | The workload runs with the caller's normal token on a single-user host | Claim 9 cases with the shipped signed helper on hosted Windows Server, on Windows 11 with Smart App Control enforced, and under an enforced App Control for Business policy with a rule that admits the helper's signer |
| Linux x64 and arm64 | Keeper as subreaper, root in a new session behind a launch gate; end on `waitpid` `ECHILD` and EOF ([note](../../delivery/posix-job-containment.md)) | Always `unconfirmed` | Membership cannot be recovered after the subreaper dies | Claim 9 cases with the shipped keeper in hosted CI for each architecture, arm64 on a hosted arm64 runner |
| WSL2, interop disabled | As Linux, plus the bridge's request-bound response for Windows callers | As Linux; a lost or malformed bridge reply is `unconfirmed` | Windows processes started through interop lie outside Linux ancestry; the distribution must stay configured for Linux workloads | Claim 9 cases in a WSL2 distribution with the shipped keeper |
| Linux container | As Linux, inside the container | As Linux; stopping the container is keeper loss | Decision 4 | Claim 9 cases inside a container on a hosted Linux runner |
| macOS arm64, x64 best effort | One launchd job per supervised job in the user's `gui` domain gives a fresh resource coalition; end when the root's wait status, EOF and a coalition holding the keeper alone agree ([proof](../../delivery/macos-process-proof.md)) | `crash-cleanup` when the kernel counts no member or no longer knows the coalition; otherwise `unconfirmed` | Two undocumented interfaces; a logged-in session; processes started through launchd or LaunchServices lie outside; a PID reused between reading the coalition and signalling | The proof's cases with the product implementation on a hosted Apple Silicon runner, one run with system integrity protection enabled and a standard account, and one measurement on the previous major version |

7. Lifecycle evidence from a runtime-compiled helper stays valid for its mechanism in the
   environment where it ran. An environment counts as qualified for normal installation only with a
   run of the shipped artifact.

### macOS

8. Version 1 uses the launchd coalition mechanism on macOS. It relies on two undocumented
   interfaces: the coalition flavor of `proc_pidinfo` and `coalition_info_resource_usage`.
   `temrax doctor` and the first use on a host run a self-check of both against the measured
   behaviour. When they behave differently, the supervisor refuses with a named reason. A logged-in
   desktop session is required. Headless and SSH-only hosts are refused with a named reason. Before
   macOS qualifies, one run uses system integrity protection enabled and a standard account, and one
   measurement covers the previous major version. Where that run happens stays open: a rented Mac or
   a contributor's Mac. The hosted runners have system integrity protection disabled and an
   administrator account. Amendment of 2026-12-21: version 1 does not wait for the run with a
   standard account. It supports macOS on the hosted evidence without naming it qualified, and the
   run stays an open gap to close after version 1. The hosted check counts as the measurement on
   the previous major version.
9. macOS keeps the claim 9 contract of decision 5. After keeper loss it can end more jobs than
   Linux can, because `crash-cleanup` follows when the kernel proves the coalition empty. That is a
   property of the mechanism, not a stronger promise.
10. Background notices stay open until measured. Measure on a real desktop session whether macOS
    shows a notice per launchd job. If it does, choose a submission form without a persistent
    background item. Record whether device management controls Login Items,
    Gatekeeper or notifications. If it does, the observation covers only managed Macs.
    Keep [unmanaged desktop evidence](../../delivery/gaps.md#qualification) open.
    Amendment of 2026-12-21: version 1 does not wait for this measurement or for a change that
    follows from it. The visible notice is an open gap to close after version 1.

### Normal installation

11. Normal installation and operation need no local helper compilation, no manual helper
    management, no administrator rights and no disabled security feature or exception. Prebuilt
    native artifacts are allowed.
12. Running the Linux supervisor from TypeScript implicitly selects contributor mode.
    It builds from source with `cc` on `PATH`, outside the release binary pin. Installed
    JavaScript requires the pinned executable even if a cached copy exists. A missing or
    changed file blocks startup. See [helper selection](../../../packages/supervisor/src/posix/compiler.ts).
13. Ship the Linux x64 and arm64 keepers in `@temrax/supervisor`. Link musl statically so each
    architecture uses one binary across C libraries. Build both reproducibly from the same source
    with a pinned toolchain. The candidate and final tarballs must match byte for byte. The Linux
    helpers carry a pinned SHA-256 and build provenance. Windows and macOS use signed helpers in
    platform packages selected by `os` and `cpu`. Before every use check the helper against the
    hash pinned in the installed release. Refuse missing or changed files without compiling a
    replacement. The Windows amendment below specifies which files carry the signature.

### Trust mechanisms per operating system

14. Windows has three separate mechanisms. Authenticode identifies the publisher and shows that the
    file is unchanged since signing. Smart App Control lets a binary run when its cloud service
    predicts it safe. When it cannot predict, a binary signed with a certificate from a certificate
    authority in Microsoft's Trusted Root Program runs, and unsigned code is blocked. It offers no
    per-app exception. App Control for Business follows the organization's policy: enforced or
    audit, with hash, path, publisher, managed installer or Intelligent Security Graph rules. A
    signature alone does not admit a binary. The helper runs under an enforced policy only when a
    rule admits it, for example a publisher rule for its signer. Temrax counts App Control hosts as
    qualified only under such a policy.
15. On Apple Silicon every executable needs a valid code signature to run. An ad-hoc signature
    suffices, and the linker applies one. Gatekeeper checks downloaded software before it first
    opens. Outside the App Store it requires a Developer ID signature and notarization, which a
    quarantined ad-hoc signed binary does not meet. An app decides whether the files it creates are
    quarantined. Whether an npm installation quarantines the helper is measured at the release step;
    if it does, the helper is notarized.
16. Linux enforces nothing by default. Hardened hosts may mount the helper store `noexec` or run
    fapolicyd or IMA appraisal. There the helper runs only when the operator admits it by path, hash
    or signature. Otherwise the supervisor reports `helper_start_failed` with its cause and stays
    fail closed. Hardened hosts are not qualified environments of version 1.

### Amendments and open points

17. Amendments. Record 0007, decision 2 names Windows, Linux, macOS and WSL and treats Linux
    containers as Linux environments. Record 0009, decision 11 sets the trust boundary for
    executing shipped native code. Record 0010, decision 5 admits prebuilt helper packages; its
    platform sentence defers to this record. REQ-SUP-001 names the environments of decision 1.
    REQ-DIST-014 records the installation goal. Claim 9 names its evidence per environment through
    decision 6.
18. The release step decides the signing provider, publisher identity, key custody and cost. No
    release names Windows or macOS qualified for normal installation before signed helpers ship.

## Consequences

The [guarantee table](../../delivery/guarantees.md#platform-evidence) distinguishes the
mechanism on each platform from qualification of the packaged release. Earlier results
apply only to the environments and builds tested. See the [open checks](../../delivery/gaps.md#qualification)
for desktop management policy, installation and background notices.

Amendment of 2026-12-06: the owner decided that the Windows keeper is a Python script, `keeper.py`,
run by the unchanged, publisher-signed `python.exe` of the official CPython embeddable distribution
for x64 ([proof](../../delivery/windows-python-keeper-proof.md)). Decisions 12, 13 and 18 keep their
text; for Windows they read as follows from this date. The runtime's files and `keeper.py` are
pinned by SHA-256 in the installed release and checked before every start; any other file is
refused, as decision 13 and record 0009, decision 11 require for a helper. They come through the
regular package distribution: decision 13's separate package for Windows x64 carries the runtime's
files unchanged together with `keeper.py`. The package includes 33 unchanged files from the official
CPython 3.15.3 archive (17,052,637 bytes retained), including the publisher-signed binaries,
`LICENSE.txt` and `python.cat`.
The package omits the OpenSSL and SQLite files `_hashlib.pyd`, `_ssl.pyd`,
`libcrypto-3.dll`, `libssl-3.dll`, `_sqlite3.pyd` and `sqlite3.dll`.
No job path downloads the runtime, and a missing package
is refused as decision 13 states; the proof's download into a cache served the proof only. Temrax
ships no native binary of its own on Windows: the only executable images it starts there are the
runtime publisher's signed files, unchanged. Decision 13's own prebuilt helpers, signed or with
provenance as it states, therefore apply to Linux and macOS only, and the signing provider of
decision 18 concerns macOS alone. Under decision 14 Smart App Control and App Control judge the
runtime's files, not the script; an App Control policy admits the keeper through a rule for the
runtime's signer, and the evidence column of decision 6 reads so for Windows x64. Python security
releases are taken up through Temrax releases: a new runtime version is a new pin in a new Temrax
release, never an update in place. The claim 9
contract of decision 5 and the mechanism of decision 6 are unchanged.

### Options considered

The first option of each was the architect's recommendation. The owner chose it in every case, and
the decisions above state it.

- **Decisions 1–4, target matrix.** (a) As in the table: Windows 11 x64; Linux x64 and arm64, arm64
  qualified on a hosted arm64 runner; WSL2 with interop disabled; Linux containers as a Linux
  environment with stated prerequisites; macOS on Apple Silicon; macOS on Intel best effort; Windows
  on arm64 refused with a named reason. (b) As (a) with Windows on arm64 as a target, which needs an
  arm64 helper and its own qualification. (c) As (a) with macOS on Intel as a full target, which
  ties the release to an Intel runner.
- **Decision 8, macOS mechanism and limits.** (a) The launchd coalition mechanism with a self-check
  that refuses when either undocumented interface behaves differently, a logged-in desktop session
  required, headless and SSH-only hosts refused, and before qualification one run with system
  integrity protection enabled and a standard account and one measurement on the previous major
  version. (b) Only documented interfaces: in the proof the process group and session alone
  confirmed an end while a daemon lived, and process listing by ancestry, made fail closed, turns
  every unknown parent into `unconfirmed`. (c) macOS stays refused in version 1.
- **Decision 9, macOS guarantee level.** (a) The same claim 9 contract as everywhere, stating that
  after keeper loss macOS can end more than Linux through `crash-cleanup`, without a promise beyond
  the contract. (b) The Linux level on macOS too: never `crash-cleanup` after keeper loss, which
  blocks more job directories than the mechanism needs.
- **Decision 10, background notices.** (a) Measure on a real desktop session first; if macOS shows
  a notice per launchd job, choose a submission form without a persistent background item before
  version 1; open until measured. (b) Accept a notice per job without measuring.
- **Decision 13, installation form.** (a) Prebuilt helpers as separate npm packages per platform
  and architecture, a pinned SHA-256 checked before every use, anything else refused; Windows and
  macOS signed, Linux unsigned with the pinned hash and build provenance; provider and identity at
  the release step. (b) All helpers in the one main package: larger downloads, the same checks. (c)
  Download at first use from a release host: a network dependency at run time and a second trust
  channel. (d) Keep runtime compilation: misses the goal of decisions 11 and 12.

### Sources

- Microsoft: [Smart App Control overview](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/overview),
  [Sign your app for Smart App Control](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/code-signing-for-smart-app-control),
  [Test app signatures with Smart App Control](https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/test-your-app-with-smart-app-control),
  "Smart App Control Frequently Asked Questions" on Microsoft Support,
  [App Control policy rules and file rules](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/app-control-for-business/design/select-types-of-rules-to-create),
  [App Control with the Intelligent Security Graph](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/app-control-for-business/design/use-appcontrol-with-intelligent-security-graph),
  [Authenticode](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/authenticode).
- Apple: [macOS Big Sur 11.0.1 universal apps release notes](https://developer.apple.com/documentation/macos-release-notes/macos-big-sur-11_0_1-universal-apps-release-notes),
  [Notarizing macOS software before distribution](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution),
  [Gatekeeper and runtime protection](https://support.apple.com/guide/security/gatekeeper-and-runtime-protection-sec5599b66df/web),
  [LSFileQuarantineEnabled](https://developer.apple.com/documentation/bundleresources/information-property-list/lsfilequarantineenabled),
  [SMAppService](https://developer.apple.com/documentation/servicemanagement/smappservice).
- Linux: [mount(8)](https://man7.org/linux/man-pages/man8/mount.8.html),
  [fapolicyd](https://github.com/linux-application-whitelisting/fapolicyd),
  [IMA policy](https://www.kernel.org/doc/Documentation/ABI/testing/ima_policy).
- npm and GitHub: [package.json `os` and `cpu`](https://docs.npmjs.com/cli/v11/configuring-npm/package-json),
  [provenance statements](https://docs.npmjs.com/generating-provenance-statements),
  [GitHub-hosted runners](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).
