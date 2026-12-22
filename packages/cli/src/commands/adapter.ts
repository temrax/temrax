// The stack adapter `command`: the project's own test commands from the base configuration
// (`docs/design/test-commands.md`). Tier 1: every change affects every command, and nothing is
// selected or reused. It learns only the names and formats of the commands. The commands
// themselves are tools of the environment profile, so a request never carries one.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { StackOperation, StackOutputs, StackRequest } from '@temrax/schema/stack-protocol';
import type { StepBody } from '@temrax/schema/verify';
import type { PythonStack, PythonStackAnswer } from '@temrax/stack-python';
import { reportReader } from './formats/index.ts';
import { copyPath, indexPath, judgeReports, readIndex } from './judge.ts';

export interface AdapterCommand {
  readonly name: string;
  readonly format: string;
}

const RUNNER = 'command';
const KIND = 'project';

export const commandTool = (name: string) => `command-${name}`;
/** A command has no test files of its own; this name stands for its whole suite. */
const memberOf = (name: string) => `.temrax/commands/${name}`;

const answered = <K extends StackOperation>(output: StackOutputs[K]) =>
  ({ outcome: 'answered', output }) as const;
const refused = (reason: 'invalid_request' | 'tool_failed') =>
  ({ outcome: 'refused', reason }) as const;

/** The bytes of a file in the private report folder, reached without a link, else `null`. */
export function readPrivateFile(root: string, path: string): Uint8Array | null {
  try {
    const file = join(root, ...path.split('/'));
    if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

/** The adapter for the commands of the base; it answers like every other stack adapter. */
export function commandStack(
  commands: readonly AdapterCommand[],
  reportRoot: string | undefined,
): PythonStack {
  const known = new Map(commands.map((command) => [command.name, command]));
  const names = [...known.keys()].sort();

  const stepOf = (name: string): StackOutputs['steps']['steps'][number] => ({
    group: name,
    step: {
      label: name,
      class: 'test',
      testKind: KIND,
      runner: RUNNER,
      members: [memberOf(name)],
      command: { tool: commandTool(name), cwd: '.', args: [`--report=${indexPath(name)}`] },
      inputs: 'repository',
      outputs: [indexPath(name)],
      resources: [],
      needs: { window: false, capture: false },
      fixed: false,
      risks: [],
      criteria: [],
    },
    qualification: { outcome: 'qualified', reason: null },
    listing: null,
    report: { path: indexPath(name), stdout: false },
  });

  function evidence(input: {
    readonly step: StepBody;
    readonly report: string;
    readonly reportDigest?: string;
  }) {
    const command = known.get(input.step.label);
    if (!command || input.report !== indexPath(command.name)) return refused('invalid_request');
    const reader = reportReader(command.format);
    const bytes = reportRoot === undefined ? null : readPrivateFile(reportRoot, input.report);
    if (reader === null || bytes === null) return refused('tool_failed');
    const { reportDigest } = input;
    if (
      reportDigest !== undefined &&
      createHash('sha256').update(bytes).digest('hex') !== reportDigest
    )
      return refused('invalid_request');
    const index = readIndex(bytes, command.name);
    if (index === null) return refused('tool_failed');
    const { passed, failed, skipped, problems } = judgeReports(index, reader, (number) =>
      readPrivateFile(reportRoot!, copyPath(command.name, number)),
    );
    // A failed case is red whatever else is missing. Anything else needs complete reports.
    if (failed.length === 0 && problems.length > 0) return refused('tool_failed');
    const total = passed + failed.length + skipped;
    return answered<'evidence'>({
      ...(reportDigest === undefined ? {} : { reportDigest }),
      step: input.step.id,
      cases: { total, passed, failed: failed.length, skipped },
      files: [
        {
          path: memberOf(command.name),
          testKind: KIND,
          cases: total,
          failed: failed.length,
          ...(reportDigest === undefined ? {} : { detail: null }),
        },
      ],
      images: [],
      fingerprint: null,
    });
  }

  function answer(request: StackRequest) {
    switch (request.operation) {
      case 'describe':
        return answered<'describe'>({
          adapter: RUNNER,
          adapterVersion: 1,
          pathClasses: [KIND],
          testKinds: [KIND],
          runners: [{ runner: RUNNER, runnerVersion: 1 }],
          riskClasses: [],
          fixed: [],
        });
      case 'layout':
        return answered<'layout'>({
          classes: request.input.paths.map((path) => ({ path, class: KIND })),
        });
      case 'affected':
        return answered<'affected'>({
          tests: names.map((name) => ({ path: memberOf(name), testKind: KIND })),
          groups: names.map((name) => ({ group: name, members: [memberOf(name)] })),
          unknown: [],
        });
      case 'steps': {
        const { groups } = request.input;
        if (
          groups.some(
            ({ group, members }) =>
              !known.has(group) || members.length !== 1 || members[0] !== memberOf(group),
          )
        )
          return refused('invalid_request');
        return answered<'steps'>({ steps: groups.map(({ group }) => stepOf(group)) });
      }
      case 'inventory':
        // The cases of a foreign tool are known only after it ran.
        return answered<'inventory'>({
          steps: request.input.steps.map((step) => ({
            step: step.id,
            outcome: 'not_listable',
            files: null,
          })),
        });
      case 'evidence':
        return evidence(request.input);
    }
  }

  return Object.freeze<PythonStack>({
    answer: <K extends StackOperation>(request: Extract<StackRequest, { operation: K }>) =>
      answer(request) as PythonStackAnswer<K>,
  });
}
