// The commands of the `pytest` runner: the project's whole suite with pytest's own JUnit report, and
// pytest's list mode for the same suite. The runner builds every argument vector itself and vouches
// only for steps whose command is exactly the one it builds: nothing from a project, a
// configuration or a candidate is passed through. `python` is a tool name the core resolves to the
// project's own Python, never one Temrax picks.
import type { StepDraft } from '@temrax/core/evidence';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepCommand } from '@temrax/schema/verify';

export const pytestRunnerName = 'pytest';
export const pytestRunnerVersion = 1;
export const pytestTestKind = 'pytest';

const reportSuffix = '.xml';
const listingSuffix = '.list.txt';

/**
 * `python -B -m pytest --rootdir=. --junitxml=<report>`: the whole suite as the project's
 * configuration selects it, naming no member; `-B` prevents writing `__pycache__` into the
 * checkout and `--rootdir=.` keeps node IDs relative to the checkout.
 */
export function pytestCommand(report: string): StepCommand {
  return {
    tool: 'python',
    args: ['-B', '-m', 'pytest', '--rootdir=.', `--junitxml=${report}`],
    cwd: '.',
  };
}

/** The listing report that belongs to a step's report: `<name>.xml` → `<name>.list.txt`. */
export function listingPathOf(report: string): string | null {
  return report.endsWith(reportSuffix) && report.length > reportSuffix.length
    ? report.slice(0, -reportSuffix.length) + listingSuffix
    : null;
}

/**
 * pytest's list mode for the same suite, its stdout saved by the core at the listing report:
 * `python -X utf8 -m pytest --collect-only --verbosity -1 -rN --color=no -W ignore --rootdir=.`.
 * UTF-8 mode makes the output UTF-8 on every platform; `--verbosity -1` and `-rN` override a
 * configured verbosity and summary; `-W ignore` keeps warning text out of it.
 */
export function pytestListing(report: string): Listing | null {
  const path = listingPathOf(report);
  if (path === null) return null;
  return {
    tool: 'python',
    args: [
      '-B',
      '-X',
      'utf8',
      '-m',
      'pytest',
      '--collect-only',
      '--verbosity',
      '-1',
      '-rN',
      '--color=no',
      '-W',
      'ignore',
      '--rootdir=.',
    ],
    cwd: '.',
    report: path,
    stdout: true,
  };
}

/** Whether `step` is exactly a test step this runner builds; it vouches for nothing else. */
export function isPytestStep(step: StepDraft): boolean {
  if (step.class !== 'test' || step.runner !== pytestRunnerName || step.testKind !== pytestTestKind)
    return false;
  if (step.members.length === 0 || step.outputs.length !== 1 || step.needs.window) return false;
  const report = step.outputs[0]!;
  if (listingPathOf(report) === null) return false;
  const expected = pytestCommand(report);
  return (
    step.command.tool === expected.tool &&
    step.command.cwd === expected.cwd &&
    step.command.args.length === expected.args.length &&
    step.command.args.every((argument, index) => argument === expected.args[index])
  );
}
