// A stub runner plugin for the tests. Invented report format: one line per test file,
// `<path> <cases> <failed>`. It cannot prove capture conditions, so it blocks image obligations.
import type { RunnerPlugin } from '@temrax/core/evidence';

export const toyRunner: RunnerPlugin = Object.freeze<RunnerPlugin>({
  runner: 'toy-runner',
  runnerVersion: 1,
  qualify(step) {
    if (step.runner !== 'toy-runner') return { outcome: 'blocked', reason: 'runner_unqualified' };
    if (step.needs.capture) return { outcome: 'blocked', reason: 'capture_unproven' };
    return { outcome: 'qualified', reason: null };
  },
  evidence(report) {
    const files = new TextDecoder()
      .decode(report)
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        const [path, cases, failed] = line.trim().split(' ');
        return { path: path!, testKind: 'unit', cases: Number(cases), failed: Number(failed) };
      })
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const total = files.reduce((sum, file) => sum + file.cases, 0);
    const failed = files.reduce((sum, file) => sum + file.failed, 0);
    return {
      cases: { total, passed: total - failed, failed, skipped: 0 },
      files,
      fingerprint: null,
      images: [],
    };
  },
});
