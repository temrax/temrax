// The macOS feasibility proof of process supervision: kernel and launchd facts, then the contract
// cases on two mechanisms against the contract-only oracle. Prints one JSON document. Exits 1 when
// the coalition mechanism misses the oracle or a replacement rule at any checkpoint, leaves an
// oracle checkpoint unobserved or a rule untested, or fails a control; the process-group baseline
// is measured to show where it fails and never decides the exit code.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCases } from './cases.ts';
import { compile, measureFacts } from './facts.ts';
import { installedKeeper } from './install.ts';
import { observeNotices } from './notices.ts';
import type { Tools } from './supervision.ts';

const folder = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-macos-proof-'));
let failed = true;
let stop: Awaited<ReturnType<typeof observeNotices>> | undefined;
try {
  const helper = compile(folder, 'probe');
  const { keeper, observation: installation } = await installedKeeper(
    folder,
    compile(folder, 'keeper'),
  );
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
