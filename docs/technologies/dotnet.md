# .NET (C#, F# and Visual Basic)

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus a .NET SDK and target runtimes satisfying `global.json` and your project's `<TargetFramework(s)>` on `PATH` outside the checkout, with packages restored. Temrax runs `dotnet` from `PATH` without installing or switching SDKs.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

`npx temrax init` reads tracked C#, F# and Visual Basic project files without starting the SDK. An
SDK-style solution with xUnit, NUnit or MSTest projects (or TUnit with
`Microsoft.Testing.Platform` configured in `global.json`) can use its existing test adapters;
no report converter is needed.

Before running delivery, install the SDK and target runtimes, put `dotnet` on `PATH` outside the
checkout, and restore packages in each checkout or worktree you will verify (`temrax init` prints
the exact `dotnet restore <project>` command for each configured test project, or restore the
solution with `dotnet restore Shop.sln`). Keep `bin/` and `obj/` ignored by Git so build files do
not trigger `dirty_tree` (uncommitted or unignored files). A populated NuGet cache alone does not
create the assets file in each project's `obj/` folder.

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
  `Microsoft.Testing.Extensions.TrxReport` reference. Temrax writes:

  ```sh
  dotnet test --project ./Shop.Tests.csproj -f net10.0 --no-restore -p:UseSharedCompilation=false --results-directory {reports} --report-trx --report-trx-filename dotnet-1.trx
  ```

  In `--project` mode the preset omits `--disable-build-servers` and sets
  `-p:UseSharedCompilation=false`; if MSBuild worker nodes linger after a build, set
  `MSBUILDDISABLENODEREUSE=1` and `DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1` in your environment
  (both passed through by this preset).

Both modes build with `--no-restore`. The preset adds `DOTNET_ROOT`,
`DOTNET_ROOT_X64`, `DOTNET_ROOT_X86`, `DOTNET_ROOT_ARM64`, `DOTNET_CLI_HOME`,
`NUGET_PACKAGES`, `APPDATA`, `ProgramFiles`, `MSBUILDDISABLENODEREUSE`, and
`DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER` to the platform environment.
It passes no NuGet credentials through arguments
or environment variables. Project code still has the user's file access.

A command needs exit code zero, a complete report and at least one passing test.
A failed test is red even with exit code zero. A skipped test contributes no
pass. For a data-driven MSTest result, each row counts once. The enclosing
result adds no test. Its outcome must agree with the rows, and the summary
must agree with the row and ordinary test counts. Repeated display names are
allowed. Repeated execution IDs or inconsistent results make a report unreadable.
If VSTest fails before running any test (failed summary with zero results and all counters zero),
the reader reports that the run failed without test results and points to the test host and target
runtime without quoting private output.

## .NET Framework on Windows

On Windows the VSTest preset also accepts SDK-style projects with literal
targets `net462`, `net47`, `net471`, `net472`, `net48` and `net481` (including
dotted spellings such as `net4.6.2` through `net4.8.1`). Modern
`-windows` targets (such as `net8.0-windows7.0`) likewise require Windows to
build and run, and `temrax init` prints a one-line note naming them. Install
the matching targeting packs or restore the reference assemblies. For `<TargetFrameworks>net48;net8.0</TargetFrameworks>` on Windows, restore both targets and run
verification on Windows; each target needs its own passing test and its own TRX file. On Linux and
macOS, when a multi-target project combines a cross-platform target (such as `net8.0`) with a
Framework (`net48`) or `-windows` (`net8.0-windows`) target (or Framework under
Microsoft.Testing.Platform), setup configures the cross-platform targets and lists the skipped
Windows-only targets under `notRun`. Setup stops and names the project only when no runnable target
remains (for example single-target `net48` on Linux/macOS, or Framework-only under
Microsoft.Testing.Platform). A single-target modern `-windows` project (such as `net8.0-windows`) on
Linux/macOS is still configured with a one-line Windows-only note. Older Framework targets and the
native Microsoft.Testing.Platform runner with Framework targets need an explicit command.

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
setup left out) rather than run. Similarly, when `.github/workflows/*.yml` (or `.yaml`) runs
`dotnet test` only on specific test projects from the repository root without a whole-solution or
dynamic target, setup configures only those projects and lists the omitted test projects under
`notRun`.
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
`Condition="'$(OS)' == 'Windows_NT'"` (and `'$(OS)' != 'Windows_NT'`) as well as
`$([MSBuild]::IsOSPlatform('Windows'|'Linux'|'OSX'|'FreeBSD'))` (and its `!` negation) for the
operating system `temrax init` runs on, and lists frameworks skipped for other systems under
`notRun`. Setup lists non-empty `<VSTestTestCaseFilter>` elements in tracked project files,
`Directory.Build.props`, and `Directory.Build.targets` under `notRun`. For a `RunSettingsFilePath`
reference, setup lists tracked files with the same filename and a non-empty `TestCaseFilter`.
It reports a possible filter on the referring file without deciding which path MSBuild uses.
Setup does not evaluate other conditional properties, MSBuild functions or variables (see
[Gaps](../delivery/gaps.md)). If a project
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

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`. Use `FormattableString.Invariant` so
`107.7` matches the criterion even when the system uses a decimal comma.

`if (Environment.GetEnvironmentVariable("TEMRAX_PROOF") is string p) File.AppendAllText(p, FormattableString.Invariant($"balance-after={x}\n"));`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).
