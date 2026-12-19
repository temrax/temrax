// Manual evidence for exactly the published release. The checkout supplies
// the measurement and the independent workload, never the adapter or keeper.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exercise } from './cases.ts';
import { digest, installation, registry, version, type Installation } from './installation.ts';
import { decide, type Evidence } from './oracle.ts';

function call(program: string, args: string[], timeout = 15000) {
  const result = spawnSync(program, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error?.message,
  };
}
type Reading = ReturnType<typeof call>;

export function quarantine(attributes: Pick<Reading, 'status' | 'stdout'>) {
  if (attributes.status !== 0) return 'unavailable';
  return /^com\.apple\.quarantine:/m.test(attributes.stdout) ? 'present' : 'absent';
}

function snapshot(path: string) {
  const attributes = call('/usr/bin/xattr', ['-l', path]);
  return { sha256: digest(path), attributes, quarantine: quarantine(attributes) };
}

interface Report extends Evidence {
  runner: string;
  arch: string;
  os?: string;
  build?: string;
  account?: string;
  sip?: Reading;
  installation?: Installation['packages'];
  before?: ReturnType<typeof snapshot>;
  after?: ReturnType<typeof snapshot>;
  signature?: Reading;
  assessment?: Reading;
  launched?: { file: string; sha256: string };
  doctor?: Reading;
  limitations: string[];
}

export function initial(runner: string): Report {
  return {
    runner,
    arch: process.arch,
    desktop: false,
    installed: false,
    firstLaunch: 'not attempted',
    observations: [],
    errors: [],
    violations: [],
    leaks: [],
    limitations: ['Visible desktop notice unmeasured'],
  };
}

export function record(report: Report) {
  const { before, after } = report;
  const errors = [...report.errors];
  if (
    before &&
    after &&
    (before.sha256 !== after.sha256 ||
      before.attributes.status !== after.attributes.status ||
      before.attributes.stdout !== after.attributes.stdout)
  )
    errors.push('Installed keeper or its attributes changed');
  const limitations = [...report.limitations];
  if (!report.desktop) limitations.push('No GUI domain for the runner account');
  const outcome = decide({ ...report, errors });
  const missingFacts = [
    !report.os && 'macOS version',
    !report.build && 'build',
    !report.account && 'account',
    (!report.before || report.before.quarantine === 'unavailable') && 'attributes before',
    (!report.after || report.after.quarantine === 'unavailable') && 'attributes after',
    report.signature?.status !== 0 && 'signature',
    report.assessment?.status == null && 'assessment',
    (report.doctor?.status == null || !report.doctor.stdout) && 'doctor',
  ].filter(Boolean);
  const { observations, ...facts } = report;
  return { ...facts, errors, limitations, ...outcome, missingFacts };
}

function save(file: string, report: Report, paths: string[]) {
  const result = record(report);
  let text = JSON.stringify(result, null, 2);
  for (const path of paths) if (path) text = text.replaceAll(path, '<runner>');
  writeFileSync(file, text + '\n');
  return result;
}

async function measure(report: Report, checkout: string, root: string, flush: () => void) {
  const uid = process.getuid!();
  const groups = call('/usr/bin/id', ['-Gn']);
  report.account =
    uid === 0
      ? 'root'
      : groups.status !== 0
        ? undefined
        : groups.stdout.split(/\s+/).includes('admin')
          ? 'administrator'
          : 'standard';
  if (report.account !== 'standard') report.limitations.push('No standard account demonstrated');
  report.os = call('/usr/bin/sw_vers', ['-productVersion']).stdout.trim();
  report.build = call('/usr/bin/sw_vers', ['-buildVersion']).stdout.trim();
  report.sip = call('/usr/bin/csrutil', ['status']);
  report.desktop =
    spawnSync('/bin/launchctl', ['print', 'gui/' + uid], { stdio: 'ignore', timeout: 5000 })
      .status === 0;
  flush();
  const expected = report.runner === 'macos-26-intel' ? 'x64' : 'arm64';
  if (
    process.platform !== 'darwin' ||
    process.arch !== expected ||
    report.os?.split('.')[0] !== report.runner.split('-')[1] ||
    uid === 0
  )
    throw new Error('Unexpected platform or account');
  // Keep npm from discovering a parent workspace even on a reused image.
  writeFileSync(join(root, 'package.json'), '{"private":true}', { flag: 'wx' });
  process.chdir(root);
  const npm = call(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--include=optional',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      '--registry=' + registry,
      'temrax@' + version,
    ],
    120000,
  );
  if (npm.status !== 0) throw new Error('npm install failed: ' + (npm.error ?? npm.status));
  const install = installation(root, checkout, process.arch);
  report.installation = install.packages;
  report.installed = true;
  process.env.TEMRAX_HELPER_STORE = join(root, 'helpers');
  report.before = snapshot(install.keeper);
  report.signature = call('/usr/bin/codesign', ['-dv', '--verbose=4', install.keeper]);
  report.assessment = call('/usr/sbin/spctl', [
    '--assess',
    '--type',
    'execute',
    '--verbose=4',
    install.keeper,
  ]);
  flush();
  try {
    if (report.desktop) await exercise(install, root, report, flush);
  } finally {
    // Doctor can launch helpers itself. Preserve the real first launch above.
    report.doctor = call(process.execPath, [install.cli, 'doctor'], 120000);
    report.after = snapshot(install.keeper);
  }
}

export async function run(runner: string, file: string, collect = measure) {
  const checkout = realpathSync.native(process.cwd());
  const report = initial(runner);
  const paths = [checkout, dirname(file), tmpdir(), homedir(), dirname(process.execPath)];
  // A cancelled run must not leave a provisional pass before cleanup.
  const flush = () =>
    save(file, { ...report, errors: [...report.errors, 'Measurement unfinished'] }, paths);
  try {
    const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-product-'));
    paths.unshift(root);
    await collect(report, checkout, root, flush);
  } catch (error) {
    report.errors.push(String(error));
  }
  return save(file, report, paths);
}

if (import.meta.main) {
  const [runner, file] = process.argv.slice(2) as [string, string];
  const result = await run(runner, file);
  process.exitCode = result.exit;
  console.log(result.runner, result.os, result.build, result.account, result.verdict);
  for (const row of result.rows) console.log(row.id, row.result);
  console.log('See product.json for diagnostics and recorded observations.');
}
