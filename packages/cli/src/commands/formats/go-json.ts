// go test -json multiplexes packages on stdout. Only a named test that ran
// proves a pass. A package can pass with no tests, or fail before any ran.
import { hasFixedSecret } from '@temrax/schema/json-text';
import { reportFormat, UnreadableReport, type ReportCase } from './types.ts';

const MAXIMUM_EVENT_LENGTH = 1024 * 1024;
const MAXIMUM_BUFFERED_CHARS = 8192;
const GO_TEST_BOILERPLATE = /^\s*(?:=== (?:RUN|PAUSE|CONT|NAME)\b|--- (?:FAIL|PASS|SKIP):)/u;

interface PackageRun {
  readonly active: Map<string, 'running' | 'paused'>;
  readonly attributeEcho: Map<string, 'start' | 'continued'>;
  readonly attributes: Map<string, [string, string][]>;
  readonly outputs: Map<string, string[]>;
  readonly outputSizes: Map<string, number>;
  readonly pkgOutputs: string[];
  pkgOutputSize: number;
  tested: boolean;
  failed: boolean;
}

function refuse(reason: string): never {
  throw new UnreadableReport(`Go: ${reason}`);
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) refuse('missing name');
  if (hasFixedSecret([value])) refuse('private name');
  return value;
}

// Go events are flat. Output is arbitrary log text, never part of a reported name.
function fields(line: string): Record<string, unknown> {
  if (line.length > MAXIMUM_EVENT_LENGTH) refuse('event too large');
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    refuse('invalid JSON event');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) refuse('expected an event');
  // Count field separators outside JSON strings before trusting the last value
  // JSON.parse retained for each key. Escaped spellings count as the same key.
  const separators = line.match(/"(?:[^"\\]|\\.)*"|:/gu)?.filter((token) => token === ':');
  const keys = Object.keys(value);
  if (
    separators?.length !== keys.length ||
    keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key))
  )
    refuse('invalid event fields');
  return value as Record<string, unknown>;
}

function event(line: string) {
  const { Action, Package, Test, Output, ImportPath, FailedBuild, Key, Value } = fields(line);
  // Go omits empty attribute strings.
  if (
    Action === 'attr' &&
    ((Key !== undefined && typeof Key !== 'string') ||
      (Value !== undefined && typeof Value !== 'string'))
  )
    refuse('invalid test attribute');
  if ((Action === 'output' || Action === 'build-output') && typeof Output !== 'string')
    refuse('missing output');
  if (Action === 'build-output' || Action === 'build-fail') {
    if (Package !== undefined || Test !== undefined || FailedBuild !== undefined)
      refuse('invalid build event');
    return {
      build: true,
      action: Action,
      path: name(ImportPath),
      output: typeof Output === 'string' ? Output : undefined,
    } as const;
  }
  if (FailedBuild !== undefined && (Action !== 'fail' || Test !== undefined))
    refuse('inconsistent build failure');
  return {
    build: false,
    action: name(Action),
    attribute:
      Action === 'attr' && typeof Key === 'string'
        ? ([Key, typeof Value === 'string' ? Value : ''] as [string, string])
        : undefined,
    path: name(Package),
    test: Test === undefined ? undefined : name(Test),
    output: Output,
    failedBuild: FailedBuild === undefined ? undefined : name(FailedBuild),
  } as const;
}

function recordTest(run: PackageRun, test: string, action: string): ReportCase['outcome'] | null {
  const state = run.active.get(test);
  if (action === 'attr' && state === 'running') return null;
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

// Go echoes each attribute as a line that can span several output events.
// Keep those fragments out of the failure budget without hiding ordinary logs.
function testOutput(run: PackageRun, test: string, output: string): string {
  const echo = run.attributeEcho.get(test);
  if (!echo) return output;
  run.attributeEcho.delete(test);
  if (echo === 'start' && !output.startsWith('=== ATTR  ')) return output;
  const end = output.indexOf('\n');
  if (end >= 0) return output.slice(end + 1);
  run.attributeEcho.set(test, 'continued');
  return '';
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

function collectMessage(lines: readonly string[] | undefined): string | null {
  if (!lines || lines.length === 0) return null;
  const meaningful = lines
    .join('')
    .replaceAll('\r\n', '\n')
    .split('\n')
    .filter((entry) => entry.trim().length > 0 && !GO_TEST_BOILERPLATE.test(entry));
  return meaningful.length > 0 ? meaningful.join('\n') : null;
}

export const goJson = reportFormat((bytes, onFailure, _sources, collectValues) => {
  const packages = new Map<string, PackageRun | null>();
  const cases: ReportCase[] = [];
  const buildFailures = new Set<string>();
  const buildOutputs = new Map<string, string[]>();
  const buildOutputSizes = new Map<string, number>();
  for (const line of lines(bytes)) {
    const entry = event(line);
    const { action, path } = entry;
    if (entry.build) {
      if (action === 'build-output' && onFailure && entry.output !== undefined) {
        const size = buildOutputSizes.get(path) ?? 0;
        if (size < MAXIMUM_BUFFERED_CHARS) {
          const list = buildOutputs.get(path) ?? [];
          list.push(entry.output.slice(0, MAXIMUM_BUFFERED_CHARS - size));
          buildOutputs.set(path, list);
          buildOutputSizes.set(path, size + entry.output.length);
        }
      }
      if (action === 'build-fail') buildFailures.add(path);
      continue;
    }

    const { test, output, failedBuild } = entry;
    const run = packages.get(path);
    if (action === 'start' && test === undefined && run === undefined) {
      packages.set(path, {
        active: new Map(),
        attributeEcho: new Map(),
        attributes: new Map(),
        outputs: new Map(),
        outputSizes: new Map(),
        pkgOutputs: [],
        pkgOutputSize: 0,
        tested: false,
        failed: false,
      });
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
      if (onFailure && typeof output === 'string') {
        if (test !== undefined) {
          const text = testOutput(run, test, output);
          if (!text) continue;
          const size = run.outputSizes.get(test) ?? 0;
          if (size < MAXIMUM_BUFFERED_CHARS) {
            const list = run.outputs.get(test) ?? [];
            list.push(text.slice(0, MAXIMUM_BUFFERED_CHARS - size));
            run.outputs.set(test, list);
            run.outputSizes.set(test, size + text.length);
          }
        } else if (run.pkgOutputSize < MAXIMUM_BUFFERED_CHARS) {
          run.pkgOutputs.push(output.slice(0, MAXIMUM_BUFFERED_CHARS - run.pkgOutputSize));
          run.pkgOutputSize += output.length;
        }
      }
      continue;
    }
    if (test !== undefined) {
      const outcome = recordTest(run, test, action);
      if (collectValues && entry.attribute) {
        const attributes = run.attributes.get(test) ?? [];
        attributes.push(entry.attribute);
        run.attributes.set(test, attributes);
      }
      if (onFailure) {
        if (action === 'attr') run.attributeEcho.set(test, 'start');
        else run.attributeEcho.delete(test);
      }
      if (outcome) {
        const id = `${path}/${test}`;
        const index = cases.length;
        const values = run.attributes.get(test);
        run.attributes.delete(test);
        cases.push({ id, outcome, ...(outcome === 'passed' && values ? { values } : {}) });
        if (outcome === 'failed' && onFailure) {
          const message = collectMessage(run.outputs.get(test));
          if (message !== null) onFailure(index, message);
        }
        run.outputs.delete(test);
        run.outputSizes.delete(test);
      }
      continue;
    }

    if (action === 'fail') {
      // A timeout, compile failure or os.Exit may leave a test without its own terminal event.
      if (!run.failed) {
        const index = cases.length;
        cases.push({ id: path, outcome: 'failed' });
        if (onFailure) {
          const buildMsg =
            failedBuild !== undefined ? collectMessage(buildOutputs.get(failedBuild)) : null;
          let activeMsg: string | null = null;
          for (const activeTest of run.active.keys()) {
            activeMsg = collectMessage(run.outputs.get(activeTest));
            if (activeMsg !== null) break;
          }
          const message = buildMsg ?? activeMsg ?? collectMessage(run.pkgOutputs);
          if (message !== null) onFailure(index, message);
        }
      }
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
  for (const path of buildFailures) {
    const index = cases.length;
    cases.push({ id: path, outcome: 'failed' });
    if (onFailure) {
      const message = collectMessage(buildOutputs.get(path));
      if (message !== null) onFailure(index, message);
    }
  }
  return cases;
});
