// What the base configuration may say about test commands beyond its schema: the adapter
// `command` has commands, no other adapter has any, and every format has an installed reader.
import type { StackConfig, TestCommandConfig } from '@temrax/schema/config';
import { reportReader } from './formats/index.ts';

export const COMMAND_STACK = 'command';
export const CHECK_FORMAT = 'exit-code';

export const isCheckFormat = (format: string): boolean => format === CHECK_FORMAT;
export const isKnownFormat = (format: string): boolean =>
  isCheckFormat(format) || reportReader(format) !== null;

export interface SettingsProblem {
  readonly stop: 'commands_unsupported' | 'format_unknown';
  readonly detail: Readonly<Record<string, unknown>>;
}

/** The commands of a project that uses the adapter `command`; empty for every other project. */
export function commandsOf(stack: StackConfig): readonly TestCommandConfig[] {
  return stack.adapter === COMMAND_STACK ? (stack.commands ?? []) : [];
}

export function settingsProblem(stack: StackConfig): SettingsProblem | null {
  const { adapter, commands = [], environment = [] } = stack;
  if (
    adapter === COMMAND_STACK
      ? commands.length === 0
      : commands.length > 0 || environment.length > 0
  )
    return { stop: 'commands_unsupported', detail: { adapter } };
  const unknown = commands.find((command) => !isKnownFormat(command.format));
  if (unknown)
    return { stop: 'format_unknown', detail: { command: unknown.name, format: unknown.format } };
  const badCheck = commands.find(
    (command) => isCheckFormat(command.format) && command.reports !== 'stdout',
  );
  return badCheck
    ? {
        stop: 'commands_unsupported',
        detail: {
          command: badCheck.name,
          format: badCheck.format,
          reason: 'exit_code_requires_stdout',
          hint: 'Format "exit-code" requires "reports": "stdout".',
        },
      }
    : null;
}
