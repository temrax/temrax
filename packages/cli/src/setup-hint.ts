// What `temrax init` says at once when the project cannot be verified as it stands. It is a hint:
// setup writes its files all the same.
import type { CheckKind, TestCommandConfig } from '@temrax/schema/config';
import { bindLaunchers } from '@temrax/stack-node';
import { programOnPath } from './commands/profile.ts';
import { COMMAND_STACK } from './commands/settings.ts';
import { cures } from './cures.ts';
import type { Host } from './host.ts';
import { composeStack } from './stacks.ts';
import { checkProblem, suiteProblem } from './suite-problem.ts';
import { stepEnvironment } from './verify-plan.ts';

/** The packages of the planned test tools that are not installed in the checkout at `root`. */
function uninstalled(root: string, required: readonly CheckKind[]): string[] {
  const stack = composeStack('node', root, required);
  const request = { protocol: 'temrax-stack', version: 1, tree: '0'.repeat(40) } as const;
  const described = stack.answer({ ...request, operation: 'describe', input: {} });
  const checks = described.outcome === 'answered' ? described.output.fixed : [];
  const affected = stack.answer({ ...request, operation: 'affected', input: { changed: [] } });
  if (affected.outcome !== 'answered') return [];
  const { groups } = affected.output;
  const steps = stack.answer({ ...request, operation: 'steps', input: { groups } });
  if (steps.outcome !== 'answered') return [];
  const tools = [...checks, ...steps.output.steps.map(({ step }) => step)]
    .map(({ command }) => command.tool)
    .filter((tool) => tool.startsWith('pkg-'));
  return bindLaunchers(root, tools).flatMap(({ outcome, identity }) =>
    outcome === 'bound' || identity === null ? [] : [identity.package],
  );
}

/** The sentence with the cure, or `null` when nothing speaks against a first verification. */
export function setupHint(
  host: Pick<Host, 'platform' | 'environment'>,
  root: string,
  stack: string,
  commands: readonly TestCommandConfig[],
  required: readonly CheckKind[],
): string | null {
  if (stack === COMMAND_STACK) {
    const path = stepEnvironment(host.platform, host.environment)?.['PATH'];
    const missing = commands.find(
      ({ tool }) => !tool.startsWith('./') && !programOnPath(host.platform, path, tool, root),
    );
    return missing ? cures.notOnPath(missing.tool) : null;
  }
  const problem = suiteProblem(stack === 'python' ? 'python' : 'node', root);
  if (problem) return problem.hint;
  if (stack === 'python') return null;
  const unread = checkProblem(root, required);
  if (unread) return unread.hint;
  const tools = uninstalled(root, required);
  return tools.length > 0 ? cures.notInstalled(tools) : null;
}
