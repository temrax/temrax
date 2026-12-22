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

Each test project and target framework gets one command. Its name says which one it is, such as
`shop-tests-net8-0`, shortened to 32 characters. For example, for an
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
  `--report-trx` and `-p:UseSharedCompilation=false`.

Both modes build with `--no-restore`. The preset adds `DOTNET_ROOT`,
`DOTNET_ROOT_X64`, `DOTNET_ROOT_X86`, `DOTNET_ROOT_ARM64`, `DOTNET_CLI_HOME`,
`NUGET_PACKAGES`, `APPDATA` and `ProgramFiles` to the platform environment.
It passes no NuGet credentials through arguments
or environment variables. Project code still has the user's file access.

A command needs exit code zero, a complete report and at least one passing test.
A failed test is red even with exit code zero. A skipped test contributes no
pass. Repeated display names are allowed. A repeated execution ID, inconsistent
summary or unsupported result such as nested test results makes a report unreadable.

## Discovery limits

With a .NET marker outside test folders, setup also finds projects under
`test/` and `tests/` even without a solution file. This keeps test fixtures
in other stacks from introducing a .NET requirement on their own. Setup also
checks projects outside a solution's membership. It looks for test SDKs,
test adapters or `IsTestProject` and literal
`TargetFramework` or `TargetFrameworks` values, including declarations in nearby
`Directory.Build.props` and `Directory.Build.targets`. Check the commands printed
by setup when adding or removing test projects or targets. Existing command
configurations stay in place. The limit is 32 commands across the repository.

In mixed solutions, setup checks SDK-style F# and Visual Basic test projects
with the same rules as C#. Each needs its own test run and report.
If a project references TUnit or a TUnit component, setup names the project
and asks for an explicit command. Setup skips projects under `bin`, `obj`, `node_modules`,
`vendor`, `fixtures`, `example`, `examples`, `sample`, `samples`, `third_party`,
`testdata`, `__tests__` and `docs`.

Setup reads `global.json` in the detected project folder. Keep the runner
selection there. A malformed file, unknown `test.runner`, missing native TRX
support or a true or computed `TestingPlatformDotnetTestSupport` bridge
setting in VSTest mode requires an explicit command.

For custom imports, computed targets or the older VSTest-to-platform bridge,
supply explicit [test commands](../design/test-commands.md) with
`--test-format trx` and a separate required report per run. The preset covers
modern SDK-style C# projects. It does not configure .NET Framework 4.x.
