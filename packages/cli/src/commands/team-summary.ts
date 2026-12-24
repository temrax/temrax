import { appendFileSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { enforcingCovers } from '@temrax/verify';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { CommandAnswer } from './answer.ts';

const names = new Map<string, string[]>();
for (const [tools, files] of [
  ['npm pnpm yarn bun npx', 'package.json'],
  ['./mvnw mvn', '.mvn/maven.config .mvn/jvm.config'],
  ['./gradlew gradle', 'gradle.properties'],
  ['dotnet', 'Directory.Build.props Directory.Build.targets nuget.config global.json'],
  ['composer', 'composer.json'],
  ['tox python pytest', 'tox.ini pytest.ini setup.cfg pyproject.toml'],
  ['make', 'Makefile'],
] as const)
  for (const tool of tools.split(' ')) names.set(tool, files.split(' '));

export function commandNotices(commands: readonly TestCommandConfig[], changed: readonly string[]) {
  const watched = commands.flatMap(({ tool, cwd, wrapper }) => {
    const folder = cwd && cwd !== '.' ? cwd + '/' : '';
    return [...(wrapper ?? []), ...(names.get(tool) ?? []).map((file) => folder + file)];
  });
  const files = changed.filter((file) => watched.some((prefix) => enforcingCovers(prefix, file)));
  return files.length ? [{ code: 'command_inputs_changed', files }] : [];
}
export type Origin = 'base' | 'change';
export interface TeamCommand extends CommandAnswer {
  rules: Origin;
  outcome: 'passed' | 'red' | 'no_results';
  tail?: string;
}
export interface TeamResult {
  outcome: 'blocked' | 'passed' | 'admitted' | 'not_set_up' | 'checked_out';
  reason?: string;
  detail?: unknown;
  trial?: 'setup' | 'manual';
  failedRules?: Origin;
  notices?: ReturnType<typeof commandNotices>;
  commands?: TeamCommand[];
  runs?: Record<Origin, number>;
}
export function summary(
  path: string,
  commit: string,
  base: string | undefined,
  result: TeamResult,
  head?: string,
) {
  const { version } = JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, 'utf8'));
  const lines = [
    `## Temrax ${version} · ${result.outcome}`,
    `Commit ${commit}`,
    `Base ${base ?? 'unavailable'}`,
  ];
  if (head) lines.push(`Head ${head}`);
  if (result.reason) lines.push(result.reason);
  if (result.outcome === 'not_set_up') lines.push('No team check is set up on main. No tests ran.');
  if (result.trial === 'setup') lines.push('Setup trial.');
  for (const item of result.notices ?? []) lines.push(item.code, ...item.files);
  for (const command of result.commands ?? []) {
    lines.push(
      `${command.rules} / ${command.name} — ${command.outcome}`,
      ...command.failed,
      ...command.problems,
    );
    if (command.tail) lines.push(command.tail);
  }
  // Project output is text, never instructions or markup for the summary renderer.
  const text = lines
    .slice(1)
    .map((line) => (hasFixedSecret([line]) ? '[withheld]' : line))
    .join('\n')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  appendFileSync(
    path,
    lines[0] +
      '\n\n<pre>' +
      text.slice(0, 240000) +
      '</pre>\n' +
      (result.trial === 'manual' ? '\nTrial run, no verdict.\n' : ''),
  );
}
