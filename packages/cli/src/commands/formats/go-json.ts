// go test -json multiplexes packages on stdout. Only a named test that ran
// proves a pass. A package can pass with no tests, or fail before any ran.
import { decodeJsonText } from '@temrax/schema/json-text';
import { UnreadableReport, type ReportCase } from './types.ts';

const MAXIMUM_EVENT_LENGTH = 1024 * 1024;

interface PackageRun {
  readonly active: Map<string, 'running' | 'paused'>;
  tested: boolean;
  failed: boolean;
}

function refuse(reason: string): never {
  throw new UnreadableReport(`Go: ${reason}`);
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) refuse('missing name');
  return value;
}

function event(line: string) {
  const value = decodeJsonText(
    line,
    MAXIMUM_EVENT_LENGTH,
    () => new UnreadableReport('Go: invalid JSON event'),
  );
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('expected an event');
  const { Action, Package, Test, Output, ImportPath, FailedBuild } = value as Record<
    string,
    unknown
  >;
  if ((Action === 'output' || Action === 'build-output') && typeof Output !== 'string')
    refuse('missing output');
  if (Action === 'build-output' || Action === 'build-fail') {
    if (Package !== undefined || Test !== undefined || FailedBuild !== undefined)
      refuse('invalid build event');
    return { build: true, action: Action, path: name(ImportPath) } as const;
  }
  if (FailedBuild !== undefined && (Action !== 'fail' || Test !== undefined))
    refuse('inconsistent build failure');
  return {
    build: false,
    action: name(Action),
    path: name(Package),
    test: Test === undefined ? undefined : name(Test),
    output: Output,
    failedBuild: FailedBuild === undefined ? undefined : name(FailedBuild),
  } as const;
}

function recordTest(run: PackageRun, test: string, action: string): ReportCase['outcome'] | null {
  const state = run.active.get(test);
  if (action === 'run' && state === undefined) {
    run.tested = true;
    run.active.set(test, 'running');
  } else if (action === 'pause' && state === 'running') {
    run.active.set(test, 'paused');
  } else if (action === 'cont' && state === 'paused') {
    run.active.set(test, 'running');
  } else if (state === 'running' && (action === 'pass' || action === 'skip' || action === 'fail')) {
    run.active.delete(test);
    if (action === 'fail') run.failed = true;
    return action === 'pass' ? 'passed' : action === 'fail' ? 'failed' : 'skipped';
  } else refuse('unexpected test event');
  return null;
}

function lines(bytes: Uint8Array): string[] {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    refuse('invalid UTF-8');
  }
  if (!text.endsWith('\n')) refuse('incomplete event stream');
  return text.slice(0, -1).split('\n');
}

export function goJson(bytes: Uint8Array): readonly ReportCase[] {
  const packages = new Map<string, PackageRun | null>();
  const cases: ReportCase[] = [];
  const buildFailures = new Set<string>();
  for (const line of lines(bytes)) {
    const entry = event(line);
    const { action, path } = entry;
    if (entry.build) {
      if (action === 'build-fail') buildFailures.add(path);
      continue;
    }

    const { test, output, failedBuild } = entry;
    const run = packages.get(path);
    if (action === 'start' && test === undefined && run === undefined) {
      packages.set(path, { active: new Map(), tested: false, failed: false });
      continue;
    }
    if (!run) refuse('event outside a running package');
    if (action === 'output') {
      // Cached results also have timestamps and individual run/pass events.
      if (
        test === undefined &&
        typeof output === 'string' &&
        /^ok\s+\S+\s+\(cached\)/u.test(output)
      )
        refuse('cached test result, run go test with -count=1');
      continue;
    }
    if (test !== undefined) {
      const outcome = recordTest(run, test, action);
      if (outcome) cases.push({ id: `${path}/${test}`, outcome });
      continue;
    }

    if (action === 'fail') {
      // A timeout or os.Exit may leave a test without its own terminal event.
      if (!run.failed) cases.push({ id: path, outcome: 'failed' });
      if (failedBuild !== undefined) buildFailures.delete(failedBuild);
    } else if (
      (action !== 'pass' && action !== 'skip') ||
      run.active.size > 0 ||
      (action === 'skip' && run.tested)
    )
      refuse('unexpected package result');
    packages.set(path, null);
  }
  if ([...packages.values()].some((run) => run !== null)) refuse('unfinished package');
  for (const path of buildFailures) cases.push({ id: path, outcome: 'failed' });
  return cases;
}
