For maintainers of Temrax. You do not need this page to use it.

# Windows keeper on the CPython embeddable runtime: proof

This proof records the original 3.15.2 runtime. The [updated package](releasing.md)
uses 33 files from CPython 3.15.3 without OpenSSL and SQLite.

**Verdict: meets the contract.** `keeper.py`, a port of the C# keeper to Python with `ctypes`, run
by the unchanged, signed `python.exe` of the official CPython 3.15.2 embeddable distribution, met
every case of [windows-job-containment.md](windows-job-containment.md) that the earlier Windows
proof exercises. The unchanged Windows adapter drove it. It passed on the hosted Windows runner
under Node 26.13.1 and 24.12.0, and on a Windows 11 host with Smart App Control in enforce mode,
where Code Integrity blocked nothing. The reasons and the limits follow at the end.

This is a prototype. No product path changed: the shipped adapter still builds and runs the C#
keeper.

## What runs

- `keeper.py` ports `packages/supervisor/src/windows/keeper.ts` and `win32.ts` verb for verb
  (`keeper`, `file`, `stream`, `identity`, `birth`, `seal`, `cleanup`), with the same exit codes,
  the same record files and the same lines in them. It uses the standard library only. Windows calls
  go through `ctypes.WinDLL('kernel32', use_last_error=True)`, each with declared argument and
  result types.
- The proof loads the shipped adapter `packages/supervisor/src/windows/index.ts` unchanged. A module
  resolve hook (`adapter.ts`) points three of the adapter's own imports to `python-helper.ts`:
  provisioning answers with the pinned `python.exe`; the check before every helper call compares
  `python.exe` and `keeper.py` with the digests the job recorded; a start of `python.exe` gets
  `-I -S -B keeper.py` before its arguments. Folder checks, artifact records, start once,
  inspection, cancellation and recovery are the product's own code.
- Fixtures are scripts only: the Node fixture tree of `scripts/windows-proof/fixture.ts` and the
  Python witnesses of `witness.py`, which replace the compiled C# witnesses. Nothing is compiled.
  WMI, read through the inbox script host, is the independent witness. The run asserts that the
  product's helper store stayed empty, so no `keeper.exe` was built, and the crash and suspend
  witnesses check that the process they stop is `python.exe` with the recorded birth time.

## Reproduce

The keeper is now the product's (`packages/keeper-win32-x64`), and the proof's scripts and its
workflow were retired with the compiled keeper; the steps below run from the commit that merged
this proof. The product's claim 9 cases run in the `windows-proof` job of CI.

On 64-bit Windows, run `node scripts/py-keeper-proof/run.ts`. It fetches the runtime once into a
cache outside the repository (`TEMRAX_PROOF_CACHE` overrides the folder), checks the SHA-256 that
python.org publishes for it, unpacks it with the inbox `tar.exe` and prints one JSON document. It
exits 1 at the first case that fails. The workflow `Python keeper proof` runs it on `windows-latest`
under Node 26.13.1 and 24.12.0 for pull requests that change the proof; it is not a required check.
In CI the run also builds the shipped C# keeper once, as the product does, for a timing reference
(`reference.ts`).

On a host with Smart App Control, run `node scripts/py-keeper-proof/host-run.ts`. It runs the same
proof under a tripwire that stops it at the first new Code Integrity block record (event 3077) of any
file, and reports the records.

## Runtime

| Property  | Value                                                                   |
| --------- | ----------------------------------------------------------------------- |
| Archive   | `python-3.15.2-embed-amd64.zip` from python.org, 13,740,486 bytes       |
| SHA-256   | `d012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62`      |
| Unpacked  | 26,496,163 bytes in 39 files                                            |
| Signature | every `.exe`, `.dll` and `.pyd` carries a valid, time-stamped signature |

The run records the Authenticode state of the files the keeper loads:

| File               | Status | Signer                     |
| ------------------ | ------ | -------------------------- |
| `python.exe`       | Valid  | Python Software Foundation |
| `python315.dll`    | Valid  | Python Software Foundation |
| `_ctypes.pyd`      | Valid  | Python Software Foundation |
| `libffi-8.dll`     | Valid  | Python Software Foundation |
| `vcruntime140.dll` | Valid  | Microsoft Windows          |

The other 29 executable files of the archive are signed by the same two signers (checked once on
the host). `keeper.py` and the standard library in `python315.zip` are no executable images.

## Results

Hosted: [run 47604608332](https://github.com/temrax/temrax/actions/runs/47604608332),
`windows-latest`, Windows build `10.0.26100`. Host: Windows 11 build `10.0.26300`, Smart App
Control in enforce mode, Node `v24.14.0`.

| Case                                  | Hosted, Node 26.13.1 | Hosted, Node 24.12.0 | Host, Smart App Control | What the case shows                                                                                                                                                                   |
| ------------------------------------- | -------------------- | -------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stream launch                         | pass                 | pass                 | pass                    | Input, the given environment and both output channels pass through the keeper; confirmed end with the root's exit code                                                                |
| Group start                           | pass                 | pass                 | pass                    | A sender outside the job attaches to the root's console; the root and its child each receive one CTRL_BREAK, the sender only its own                                                  |
| Grandchild and orphan                 | pass                 | pass                 | pass                    | One of two concurrent supervisors admits the job; the detached orphan of an exited parent still writes through the job's pipe                                                         |
| Identity after restart                | pass                 | pass                 | pass                    | A supervisor process of its own recovers the generation and the root; WMI shows the same root and orphan; a foreign token stays unconfirmed                                           |
| No replacement while running          | pass                 | pass                 | pass                    | A replacement is refused as occupied and leaves no launch marker                                                                                                                      |
| Forced end, then confirmed end        | pass                 | pass                 | pass                    | A fresh supervisor cancels; root, branch, grandchild and orphan end, then the end is confirmed; WMI lists none of them                                                                |
| Grandchild after root exit            | pass                 | pass                 | pass                    | The root exits while its grandchild lives: the job stays running and refuses a replacement until the grandchild ends                                                                  |
| Missing EOF                           | pass                 | pass                 | pass                    | A process outside the job holds a duplicate of the output writer: the keeper records zero members, confirms nothing, and the adapter answers `writer-outstanding` until it closes     |
| Missing notification                  | pass                 | pass                 | pass                    | The job is empty but the keeper is suspended before it reads `ACTIVE_PROCESS_ZERO`: the job stays running and refuses a replacement; after resume the end is confirmed                |
| Helper loss and cleanup               | pass                 | pass                 | pass                    | After the keeper is killed, an absent job and a job held open by another handle are emptied (`crash-cleanup`); a name taken by an event stays `cleanup-pending` (status 4) and blocks |
| Launch failure                        | pass                 | pass                 | pass                    | A file Windows cannot start leaves a `launch-failed` receipt                                                                                                                          |
| Deadline                              | pass                 | pass                 | pass                    | A 1.5 s deadline terminates a 60 s workload and the end is confirmed                                                                                                                  |
| Cancel before binding                 | pass                 | pass                 | pass                    | A cancellation recorded before the keeper binds makes it terminate the suspended root: confirmed end, exit code 1, no launch marker                                                   |
| Nested job                            | pass                 | pass                 | pass                    | A supervisor inside the job runs a nested job to a confirmed end                                                                                                                      |
| One replacement after a confirmed end | pass                 | pass                 | pass                    | The replacement runs once; a retried request returns the original ticket, also after a later generation; a conflicting retry is refused                                               |

After every case that ends a job, WMI lists no process of it. A replacement ran only after a
confirmed end, a crash cleanup or a launch failure, and its marker shows exactly one run.

### The host run

The passing host run started at 03:40:10 UTC on 2026-12-06 and took 33 s, under the tripwire of
`host-run.ts`. The Code Integrity log gained no block record (event 3077) during it or within three
seconds after it; its newest block record predates the run and names a compiled `keeper.exe`.

Two earlier attempts on the same host stopped at defects of the proof, not of the keeper, and left
no block record either:

1. The adapter's folder check refused the job folder. The user profile on this host passes an
   inherited full-control entry of an unresolved account SID to every folder below it, so no folder
   there belongs to the user alone. The proof now gives the scratch folder it creates, and deletes,
   an access list with only the user, as the product's `createOwnedFolder` does. Twenty probe calls
   had run before the stop.
2. Seven cases passed, then the pipe witness refused its peer. The run was started from a packaged
   (MSIX) desktop application, whose file system virtualization redirects the local application
   data folder of its child processes: the runtime's path as Python reports it differed from the
   image path Windows reports. The witnesses now compare a process's image with their own image.

In the passing run the signature step could not load its PowerShell module (Windows PowerShell
started from PowerShell 7 inherits the newer module path); the step was fixed and then read the
same five files on the host as valid, with the signers above.

## Start time

Medians in milliseconds. A probe call is one `birth` call through `spawnSync`, from Node's call to
the answer. A job start is the adapter's `start()` until the keeper has recorded the root (birth
probe, keeper launch, the root record); the Python figure covers the proof's 14 started jobs, the
reference figure five short jobs. The reference is the shipped C# keeper on the same runner, built
once by the inbox compiler.

| Environment             | `keeper.py` probe | `keeper.exe` probe | `keeper.py` job start | `keeper.exe` job start | `keeper.exe` build |
| ----------------------- | ----------------: | -----------------: | --------------------: | ---------------------: | -----------------: |
| Hosted, Node 26.13.1    |                79 |                 47 |                   420 |                    349 |                922 |
| Hosted, Node 24.12.0    |                69 |                 40 |                   372 |                    305 |                829 |
| Host, Smart App Control |                63 |                  – |                   374 |                      – |                  – |

The Python keeper costs about 30 ms more per process start, which a job pays at its start (70 ms
more in total here) and with every later inspection. Hosted runners vary by a quarter from run to
run, so the figures compare within a row only. The C# keeper pays its build once per version and
user instead, and on a host with Smart App Control that build is what gets blocked.

## Error codes

- Every Windows function is declared through `ctypes.WinDLL('kernel32', use_last_error=True)`.
  ctypes then keeps a thread-local copy of the last error: it loads that copy into the thread before
  each foreign call and saves the thread's code right after it. `ctypes.get_last_error()` returns the
  code of exactly the last call on this thread, untouched by the interpreter's own work in between.
  This is the counterpart of `SetLastError=true` and `Marshal.GetLastWin32Error()` in the C# keeper.
- `CreateJobObjectW` reports an existing name with a handle and `ERROR_ALREADY_EXISTS`. The keeper
  sets the saved code to zero before the call and reads it after a successful call too, so a name
  collision is refused, never joined.
- Helper loss: `cleanup` opens the job by its fixed name; only `ERROR_FILE_NOT_FOUND` (2) counts as
  absence, every other failure answers 4. The wrong-type case shows it: an event that holds the
  job's name makes `OpenJobObjectW` fail with another code, the adapter answers `cleanup-pending`
  with status 4, and replacement waits.
- Identity: `OpenProcess` failing with `ERROR_INVALID_PARAMETER` (87) means the process ended; any
  other failure answers 4. Output: `ReadFile` failing with `ERROR_BROKEN_PIPE` (109) is EOF; any
  other code is persisted as `read-error` before the keeper exits.
- Handles and pointers are declared with their real width, so no 64-bit handle is truncated.

## Limits

- The adapter ran unchanged, but through a resolve hook. A product version needs: provisioning of
  the runtime (fetched and pinned, or shipped: 13.7 MB packed), a store check that covers the
  runtime's files and `keeper.py` rather than one executable, and the argument prefix in the
  adapter's helper calls (`index.ts` and the identity probes of `host.ts`). The C# source and the
  compiler step go.
- Size: 26.5 MB unpacked per runtime version, against a helper of about 17 KB. The embeddable
  distribution carries modules the keeper never loads (OpenSSL, SQLite and others); the keeper
  imports `ctypes`, `os`, `queue`, `re`, `sys`, `threading`, `time` and `uuid`.
- Admission rests on the signatures of the runtime: Code Integrity judges `python.exe` and the DLLs
  it loads, not `keeper.py`, which is data to the interpreter. The integrity of `keeper.py` rests on
  the store's digest check before every call, as the proof's provider does. An App Control policy
  that does not trust the publisher of the runtime would refuse it; that was not measured.
- The host run covers one host at one time. The cloud's verdict on a file can change, so it is
  evidence for this host and this runtime version, not a promise for every host.
- A security fix in CPython changes the pinned digest: the pin is raised with the runtime, as for
  any dependency. CPython 3.15 receives security fixes for five years from its release.
- Not exercised here: the record-reading cases of `scripts/windows-proof/state-evidence.ts`
  (crafted records the adapter reads; they do not involve the keeper), and anything outside the
  contract (deliberate interference, privilege separation, several users).
- Node 24.12 support is unaffected: the keeper does not run on Node.
- A Temrax started below a packaged (MSIX) application sees its writes below the local application
  data folder redirected into the package's folder. A runtime store there works, but its real path
  differs from the one Temrax computed; any check that compares paths must read both from Windows.

## Verdict

**Meets the contract.** Reasons:

1. Containment, end, recovery and replacement held in every case on both hosted Node lines and on
   the Smart App Control host, driven by the unchanged adapter, with WMI as the independent witness.
2. The mechanism is the C# keeper's: a named job with kill-on-close, the completion port while empty,
   assignment at birth through `PROC_THREAD_ATTRIBUTE_JOB_LIST`, no breakaway, a confirmed end only
   after `ACTIVE_PROCESS_ZERO` and EOF. Records and receipts are byte-compatible.
3. Error codes are captured at the call; only `ERROR_FILE_NOT_FOUND` counts as an absent job.
4. Nothing Temrax builds is executed: the only executable images are the signed files of the
   official runtime, and none was blocked under Smart App Control.

The price is a 26.5 MB runtime per version, about 30 ms per helper process start, and the
port of a protective function with its own evidence before it can replace the C# keeper.
