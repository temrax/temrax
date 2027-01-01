import { appendFileSync, readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { randomUUID } from 'node:crypto';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { enforcingCovers } from '@temrax/verify';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { CommandAnswer } from './answer.ts';
import { teamHostMessage } from '../github-site.ts';

const names = new Map<string, string[]>();
for (const [tools, files] of [
  ['npm pnpm yarn bun npx', 'package.json'],
  ['./mvnw mvn', '.mvn/maven.config .mvn/jvm.config'],
  ['./gradlew gradle', 'gradle.properties'],
  ['dotnet', 'Directory.Build.props Directory.Build.targets nuget.config global.json'],
  ['composer', 'composer.json'],
  ['tox python pytest', 'tox.ini pytest.ini setup.cfg pyproject.toml'],
  ['make', 'Makefile'],
  ['uv poetry', 'pyproject.toml'],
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
  passed?: number;
  skipped?: number;
}
export type TeamStep = Pick<
  TeamCommand,
  'name' | 'rules' | 'outcome' | 'passed' | 'skipped' | 'failed'
>;
export interface TeamResult {
  place?: string;
  message?: string;
  outcome: 'blocked' | 'passed' | 'admitted' | 'not_set_up' | 'checked_out';
  reason?: string;
  detail?: unknown;
  hint?: string;
  remaining?: Partial<Record<Origin, number>>;
  trial?: 'setup' | 'manual';
  failedRules?: Origin;
  notices?: ReturnType<typeof commandNotices>;
  commands?: TeamCommand[];
  skippedCommands?: { name: string; rules: Origin; reason: string }[];
  steps?: TeamStep[];
  runs?: Record<Origin, number>;
}
const messages: Readonly<Record<string, string>> = {
  team_check_host: teamHostMessage,
  source_not_main:
    "This run was not started by the organization's rule, so it is no verdict. main has the team check switched on: import the organization ruleset that requires the workflow from main (docs/design/test-commands.md, Required workflow). Until then this check is red on every pull request, and nothing requires it.",
  event_unsupported:
    'This workflow was started by an event Temrax does not judge. Keep the three events of the template.',
  target_not_main: 'This pull request does not aim at main. Temrax checks changes to main only.',
  state_mismatch:
    'The work folder is not at the commit GitHub named for this run. Keep temrax team checkout as the only step that fetches the code.',
  base_not_on_main: 'The commit this change stands on is not on main. Start the run again.',
  workflow_changed_ahead:
    'main changed .github/workflows/temrax.yml after this branch began. Update the branch.',
  fetch_failed: 'The commit could not be fetched. The step needs GITHUB_TOKEN and contents: read.',
  work_folder_not_empty:
    'The work folder was not empty. No step may fetch or write there before temrax team checkout.',
  configuration_refused: 'temrax.config.json on main cannot be used:',
  new_configuration_refused: 'The temrax.config.json of this pull request cannot be used:',
  team_check_unknown: 'The value of teamCheck in temrax.config.json cannot be used:',
  tree_changed:
    'A setup step or a test changed a file that Git tracks, or left a file that .gitignore does not name.',
};
const aliases: Readonly<Record<string, string>> = {
  state_parents: 'state_mismatch',
  commands_unsupported: 'configuration_refused',
  format_unknown: 'configuration_refused',
  team_check_mode_conflict: 'team_check_unknown',
};

const origin = (rules: Origin) =>
  rules === 'base' ? 'rules of main' : 'rules of this pull request';

function clean(value: string) {
  return stripVTControlCharacters(value)
    .replace(/[^\P{Cc}\n\t]/gu, '')
    .split('\n')
    .map((line) => (hasFixedSecret([line]) ? '[withheld]' : line))
    .join('\n');
}

/** Keep only complete lines. The limit applies to the original bytes before display escaping. */
export function endLines(bytes: Buffer, limit: number) {
  const start = Math.max(0, bytes.length - limit);
  if (!start || bytes[start - 1] === 10) return clean(bytes.toString('utf8', start));
  const split = bytes.indexOf(10, start);
  return split < 0 ? '' : clean(bytes.toString('utf8', split + 1));
}

export function commandLog(name: string, bytes: Buffer) {
  const marker = randomUUID();
  const title = clean(name).replaceAll('\n', ' ');
  return Buffer.from(
    [
      '::group::' + title,
      '::stop-commands::' + marker,
      endLines(bytes, 1024 * 1024),
      '::' + marker + '::',
      '::endgroup::',
      '',
    ].join('\n'),
  );
}

export function summary(
  path: string,
  commit: string,
  base: string | undefined,
  result: TeamResult,
  head?: string,
  event?: string,
) {
  const { version } = JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, 'utf8'));
  const lines = [`## Temrax ${version} · ${result.outcome.replaceAll('_', ' ')}`];
  if (result.trial === 'setup')
    lines.push(
      'Setup trial: main has no team check yet, so this run tried the commands of this pull request.',
    );
  if (result.trial === 'manual') lines.push('Run by hand: this run does not count for any merge.');
  const kind =
    event === 'merge_group'
      ? "the merge queue's group"
      : event === 'workflow_dispatch'
        ? 'the branch as it is'
        : "GitHub's merge of this pull request into main";
  lines.push(
    `${result.commands?.length || result.steps?.length ? 'Tested' : 'Event'} commit: ${commit} (${kind})`,
  );
  if (base && base !== commit) lines.push('Rules from: ' + base);
  if (head) lines.push(`Head ${head}`);
  const results: (TeamStep | TeamCommand)[] = [...(result.commands ?? []), ...(result.steps ?? [])];
  if (result.reason) {
    const reason = result.reason;
    // Planning refusals carry the verifier's hint inside the detail.
    let detail = result.detail;
    let hint = result.hint ?? result.message;
    if (
      detail &&
      typeof detail === 'object' &&
      'hint' in detail &&
      typeof detail.hint === 'string'
    ) {
      const { hint: advice, ...facts } = detail;
      hint ??= advice;
      detail = Object.keys(facts).length ? facts : undefined;
    }
    const sentence =
      reason === 'red_evidence'
        ? results.some((c) => c.failed.length)
          ? 'Tests failed.'
          : 'The test command failed.'
        : (messages[aliases[reason] ?? reason] ?? hint);
    lines.push([sentence, '(' + reason + ')'].filter(Boolean).join(' '));
    if (detail !== undefined)
      lines.push(typeof detail === 'string' ? detail : JSON.stringify(detail));
    if (hint && hint !== sentence && !result.commands?.length && reason !== 'red_evidence')
      lines.push(hint);
    if (result.failedRules) lines.push('Failed: ' + origin(result.failedRules));
  }
  if (result.outcome === 'not_set_up') lines.push('No team check is set up on main. No tests ran.');
  for (const command of results) {
    const counts =
      command.passed === undefined
        ? ''
        : `, ${command.passed.toLocaleString('en-US')} ${command.passed === 1 ? 'test' : 'tests'} passed, ${command.skipped?.toLocaleString('en-US')} skipped`;
    lines.push(
      `${command.name}, ${origin(command.rules)}: ${command.outcome.replaceAll('_', ' ')}${counts}`,
      ...command.failed,
    );
    if ('problems' in command) {
      lines.push(...command.problems);
      if (command.tail) lines.push(command.tail);
    }
  }
  for (const { name, rules, reason } of result.skippedCommands ?? [])
    lines.push(`${name}, ${origin(rules)}: ${reason}`);
  for (const n of Object.values(result.remaining ?? {}))
    if (n) lines.push(n + (n === 1 ? ' more command did not run.' : ' more commands did not run.'));
  for (const item of result.notices ?? [])
    lines.push(
      'This pull request changes files that decide what a test command of main does. That is no fault; it is named so that a reviewer sees it:',
      ...item.files,
    );
  if (result.commands?.some((c) => c.outcome !== 'passed'))
    lines.push('The step log shows up to the last mebibyte of each failed command’s output.');
  // Project output is text, never instructions or markup for the summary renderer.
  const text = lines
    .slice(1)
    .map(clean)
    .join('\n')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  appendFileSync(path, lines[0] + '\n\n<pre>' + text.slice(0, 240000) + '</pre>\n');
}
