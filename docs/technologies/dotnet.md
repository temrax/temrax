# .NET (C#, F# and Visual Basic)

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and the .NET SDK on `PATH` outside the checkout with packages restored (for example, `dotnet restore`).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

`npx temrax init` reads tracked C#, F# and Visual Basic project files without starting the SDK. An
SDK-style solution with xUnit, NUnit, MSTest or TUnit projects can use its existing test adapters;
no report converter is needed.

Before running delivery, install the SDK and target runtimes, put `dotnet` on `PATH` outside the
checkout, and restore packages in the checkout you will verify (for example `dotnet restore Shop.sln`).
Keep `bin/` and `obj/` ignored by Git so build files do not trigger `dirty_tree` (uncommitted or
unignored files). A populated NuGet cache alone does not create the assets file in each project's
`obj/` folder.

## What runs

Each test project and target framework gets one command in `temrax.config.json`, writing one
required TRX report into `{reports}` (a placeholder that Temrax replaces at run time with a fresh
temporary folder outside your checkout; run it through Temrax, not verbatim in a shell). For
example, one xUnit project targeting `.NET 10` gets the command template below (with required
report `{reports}/dotnet-1.trx`):

```sh
dotnet test ./Shop.Tests.csproj -f net10.0 --no-restore --disable-build-servers --results-directory {reports} --logger "trx;LogFileName=dotnet-1.trx"
```

If a project targets both `.NET 8` and `.NET 10`, Temrax writes two commands and runs both targets.

- [VSTest](https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-test-vstest)
  is the default. The command uses `--logger` with the built-in TRX logger and
  `--disable-build-servers`.
- For [Microsoft.Testing.Platform](https://learn.microsoft.com/en-us/dotnet/core/tools/dotnet-test-mtp),
  select `"test": { "runner": "Microsoft.Testing.Platform" }` in the project
  folder's `global.json` with SDK 10 or later. Tests must already provide
  [TRX reporting](https://learn.microsoft.com/en-us/dotnet/core/testing/microsoft-testing-platform-test-reports),
  for example through the default MSTest.Sdk profile or an explicit
  `Microsoft.Testing.Extensions.TrxReport` reference. Temrax uses `--project`,
  `--report-trx` and `-p:UseSharedCompilation=false`. Because `dotnet test --project`
  does not accept `--disable-build-servers`, set `MSBUILDDISABLENODEREUSE=1` in
  your environment (passed through by this preset) so MSBuild worker nodes exit
  promptly after the build.

Both modes build with `--no-restore`. The preset adds `DOTNET_ROOT`,
`DOTNET_ROOT_X64`, `DOTNET_ROOT_X86`, `DOTNET_ROOT_ARM64`, `DOTNET_CLI_HOME`,
`NUGET_PACKAGES`, `APPDATA`, `ProgramFiles`, `MSBUILDDISABLENODEREUSE`, and
`DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER` to the platform environment.
It passes no NuGet credentials through arguments
or environment variables. Project code still has the user's file access.

A command needs exit code zero, a complete report and at least one passing test.
A failed test is red even with exit code zero. A skipped test contributes no
pass. Repeated display names are allowed. A repeated execution ID, inconsistent
summary or unsupported result such as nested test results makes a report unreadable.

## .NET Framework on Windows

On Windows the VSTest preset also accepts SDK-style projects with literal
targets `net462`, `net47`, `net471`, `net472`, `net48` and `net481`. Modern
`-windows` targets (such as `net8.0-windows7.0`) likewise require Windows to
build and run, and `temrax init` prints a one-line note naming them. Install
the matching targeting packs or restore the reference assemblies. For
`<TargetFrameworks>net48;net8.0</TargetFrameworks>` restore both targets,
then run verification on Windows. Each target needs its own passing test and
its own TRX file. On Linux and macOS, setup stops and names the project that
requires Windows. Older Framework targets and the native Microsoft.Testing.Platform
runner with Framework targets need an explicit command.

### Classic projects

A non-SDK project may need `packages.config`, a specific solution configuration
and its own test adapter. Setup cannot infer the assembly to run. On Windows,
restore the packages before verification. Commit a `test-framework.cmd` in
the repository root that does the following on every run.

1. Rebuild the selected test project with MSBuild using `/t:Rebuild /nr:false
/p:UseSharedCompilation=false`. Stop immediately on a nonzero exit.
2. Run `vstest.console.exe` on the newly built assembly with the matching
   adapter, `/ResultsDirectory:"%~1"` and `/Logger:"trx;LogFileName=tests.trx"`.
   Return its exit code. Use [vswhere](https://github.com/microsoft/vswhere/wiki/Find-VSTest)
   to locate the Visual Studio tools if they are absent from PATH.

For one such test project run this from the repository root.

```powershell
npx temrax init --test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"
```

Explicit commands replace automatic discovery. Include every other test
project and target in the same setup, each with its own required report.

## Discovery limits

With a .NET marker outside test folders, setup also finds projects under
`test/` and `tests/` even without a solution file. This keeps test fixtures
in other stacks from introducing a .NET requirement on their own. When the
project has a single `.sln` or `.slnx` solution file listing its projects,
test projects outside that solution are listed under `notRun` in `temrax init`'s JSON output (tests
setup left out) rather than run.
Setup looks for test SDKs, test adapters or `IsTestProject`, and evaluates
unconditional `TargetFramework` or `TargetFrameworks` values (including
references such as `$(TargetFrameworks);net10.0` whose parts are declared in
the project file and nearby `Directory.Build.props`). A literal project
property overrides the corresponding default in `Directory.Build.props`.
Setup follows literal tracked `<Import Project="..." />` files (relative or
prefixed with `$(MSBuildThisFileDirectory)`) and literal
[parent props imports](https://learn.microsoft.com/en-us/visualstudio/msbuild/customize-by-directory)
with `GetPathOfFileAbove` for unconditional properties and package references.
For `TargetFramework` and `TargetFrameworks`, setup evaluates plain OS conditions of the form
`Condition="'$(OS)' == 'Windows_NT'"` and its negation (`'$(OS)' != 'Windows_NT'`) for the
operating system `temrax init` runs on, and lists frameworks skipped for other systems under
`notRun`. It does not evaluate any other conditional properties or MSBuild functions. If a project
computes `<IsTestProject>` dynamically (for example with an MSBuild condition or variable),
`temrax init` cannot evaluate it without running MSBuild: a build helper with a non-literal
`IsTestProject` and no test packages is skipped and listed under `notRun`; when clear test projects
hold at least as many source files as unclear side projects, setup configures the clear ones and
lists the rest under `notRun`; otherwise it stops, names the unclear project first, and asks for
`--test-command`. A packable helper referencing only NUnit among the test packages needs an explicit
`<IsTestProject>true</IsTestProject>` if it also hosts tests.

Check the commands printed
by setup when adding or removing test projects or targets. Existing command
configurations stay in place. The limit is 64 commands across the repository.

In mixed solutions, setup checks SDK-style F# and Visual Basic test projects
with the same rules as C#. Each needs its own test run and report.
TUnit projects are supported when `global.json` selects
`"test": { "runner": "Microsoft.Testing.Platform" }` (the `TUnit` metapackage
bundles TRX reporting; split `TUnit.*` packages also need
`Microsoft.Testing.Extensions.TrxReport`). Without Microsoft.Testing.Platform,
setup names the TUnit project and asks for an explicit command. Setup skips projects under `bin`, `obj`, `node_modules`, `vendor`, `fixtures`,
`example`, `examples`, `sample`, `samples`, `third_party`, `testdata`,
`__tests__`, `docs`, and `.github`, and skips `templates/` unless a solution
explicitly lists the project.

Setup reads `global.json` in the detected project folder. Keep the runner
selection there. A malformed file, unknown `test.runner`, missing native TRX
support, or a true or computed `TestingPlatformDotnetTestSupport`,
`EnableNUnitRunner`, `EnableMSTestRunner`, or
`UseMicrosoftTestingPlatformRunner` setting in VSTest mode requires an explicit
command.

For custom imports, computed targets or the older VSTest-to-platform bridge,
supply explicit [test commands](../design/test-commands.md) with
`--test-format trx` and a separate required report per run.
