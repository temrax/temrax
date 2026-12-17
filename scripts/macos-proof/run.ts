// The macOS feasibility proof of process supervision: kernel and launchd facts, then the contract
// cases on two mechanisms against the contract-only oracle. Prints one JSON document. Exits 1 when
// the coalition mechanism misses the oracle or a replacement rule at any checkpoint, leaves an
// oracle checkpoint unobserved or a rule untested, or fails a control; the process-group baseline
// is measured to show where it fails and never decides the exit code.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zigCompiler } from '../linux-keeper.ts';
import { buildDarwinKeepers } from '../macos-keeper.ts';
import { runCases } from './cases.ts';
import { compileProbe, measureFacts } from './facts.ts';
import { installedKeeper } from './install.ts';
import { checkNative } from './native.ts';
import { observeNotices } from './notices.ts';
import type { Tools } from './supervision.ts';

const folder = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-macos-proof-'));
let failed = true;
let stop: Awaited<ReturnType<typeof observeNotices>> | undefined;
try {
  if (process.arch !== 'arm64' && process.arch !== 'x64')
    throw new Error('Unsupported proof architecture');
  const helper = compileProbe(folder);
  const compiler = await zigCompiler(folder);
  const native = await checkNative(compiler, folder, helper, process.arch);
  const builds = buildDarwinKeepers(
    compiler,
    folder,
    readFileSync(new URL('./keeper.c', import.meta.url), 'utf8'),
    {
      x64: 'b8b2f88a456cd00b67020390c54a9338c3679a03b3b63d3de5e6416e48ae74b9',
      arm64: 'fff8415211bce2c4c529ea0f9a38b6a726bad89bf7f9c1422536a143a2e4b9cd',
    },
  );
  const { keeper, observation: installation } = await installedKeeper(folder, builds[process.arch]);
  stop = await observeNotices(folder);
  const facts = await measureFacts(folder, helper);
  const launchd = facts.launchd as { domain?: string; freshCoalition?: boolean };
  const tools: Tools = {
    helper,
    keeper,
    boot: String((facts.environment.boot as { bootSession?: string }).bootSession).toLowerCase(),
    coalition: Number(facts.launchd.self?.coalition?.[0]),
    domain: launchd.domain ?? 'none',
  };
  const coalitionCases = join(folder, 'cases-coalition');
  const groupCases = join(folder, 'cases-group');
  mkdirSync(coalitionCases);
  mkdirSync(groupCases);
  const coalition = launchd.freshCoalition
    ? await runCases(tools, 'coalition', coalitionCases)
    : undefined;
  const group = await runCases(tools, 'group', groupCases);
  const finish = stop;
  stop = undefined;
  const notices = await finish();
  failed =
    !coalition ||
    coalition.failed.length > 0 ||
    !coalition.coverage.complete ||
    coalition.controlsFailed.length > 0 ||
    coalition.heldRule.some((check) => !check.pass) ||
    coalition.violations.length > 0 ||
    coalition.errors.length > 0 ||
    coalition.leaks.length > 0;
  console.log(
    JSON.stringify(
      {
        runner: process.env.GITHUB_ACTIONS === 'true',
        verdict: failed
          ? 'coalition mechanism missed the oracle'
          : 'coalition mechanism met the oracle',
        installation,
        native,
        notices,
        facts,
        cases: { coalition, group },
      },
      null,
      2,
    ),
  );
} finally {
  await stop?.();
  rmSync(folder, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
