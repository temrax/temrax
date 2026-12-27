# Test C# projects with Temrax

Run `temrax init` from the repository root. It reads tracked project files without
starting the SDK. An SDK-style solution with xUnit, NUnit and MSTest projects can
use its existing test adapters. No report converter is needed.

Before verification, install the SDK and target runtimes, put `dotnet` on PATH
outside the checkout and restore the packages in the checkout you will verify.
For example, run `dotnet restore Shop.sln` after checking out the change. Keep
`bin/` and `obj/` ignored by Git. A populated NuGet cache alone does not create
the assets file in each project's `obj/` folder.

## What runs

Each test project and target framework gets one command. For example, for an
xUnit project targeting both .NET 8 and .NET 10, Temrax runs the whole project
twice. Each command writes one required TRX file in its own fresh directory.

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
pass. For a data-driven MSTest result, each row counts once. The enclosing
result adds no test. Its outcome must agree with the rows, and the summary
must agree with the row and ordinary test counts. Repeated display names are
allowed. Repeated execution IDs or inconsistent results make a report unreadable.
If VSTest fails before running any test (failed summary with zero results and all counters zero),
the reader reports that the run failed without test results and points to the test host and target
runtime without quoting private output.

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
temrax init --test-command "./test-framework.cmd {reports}" --test-format trx --test-reports "{reports}/tests.trx"
```

Explicit commands replace automatic discovery. Include every other test
project and target in the same setup, each with its own required report.

## Discovery limits

With a .NET marker outside test folders, setup also finds projects under
`test/` and `tests/` even without a solution file. This keeps test fixtures
in other stacks from introducing a .NET requirement on their own. When the
project has a single `.sln` or `.slnx` solution file listing its projects,
test projects outside that solution are named under `notRun` rather than run.
Setup looks for test SDKs, test adapters or `IsTestProject`, and evaluates
unconditional `TargetFramework` or `TargetFrameworks` values (including
references such as `$(TargetFrameworks);net10.0` whose parts are declared in
the project file and nearby `Directory.Build.props`). A literal project
property overrides the corresponding default in `Directory.Build.props`.
Setup follows literal tracked `<Import Project="..." />` files (relative or
prefixed with `$(MSBuildThisFileDirectory)`) and literal
[parent props imports](https://learn.microsoft.com/en-us/visualstudio/msbuild/customize-by-directory)
with `GetPathOfFileAbove` for unconditional properties and package references.
For `TargetFramework` and `TargetFrameworks`, setup evaluates plain OS conditions
of the form `Condition="'$(OS)' == 'Windows_NT'"` and its negation
(`'$(OS)' != 'Windows_NT'`) for the operating system `temrax init` runs on; it does
not evaluate any other conditional properties or MSBuild functions. A setup produced
from OS-conditional target frameworks holds for the operating system it was made on,
and lists any frameworks skipped for other systems under `notRun`. If a build
helper sets a non-literal own `IsTestProject` without test packages, setup skips
it and names it under `notRun`. When clear test projects hold at least as many
source files as unclear side projects, setup configures the clear projects and
names the rest under `notRun`; otherwise it stops and names the main unclear
project first. A packable helper referencing only NUnit among the test packages
needs an explicit `<IsTestProject>true</IsTestProject>` if it also hosts tests.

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
