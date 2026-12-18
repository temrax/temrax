import { isAbsolute, join } from 'node:path';
import { coversSubscription, type PersonalHostAllowance } from '../host.ts';
import { nativeModelEvidence } from '../launchers/evidence.ts';
import { PathResolutionStopped, withinPathControls } from '../launchers/index.ts';
import { codexWorkArgs, denyPathMissing, LOGIN_STATUS } from '../providers/codex-cli.ts';
import { childEnvironment } from '../providers/process.ts';
import { RouterRefusal } from '../refusal.ts';
import { withoutCurrentDirectoryExecutables } from './environment.ts';
import { runNativeWork, checkLogin, clientPath, inside } from './native.ts';
import type { WorkAdapter } from './turn.ts';

export function codexWorker(options: {
  readonly executable: string;
  readonly home: string;
  readonly personalHost: PersonalHostAllowance | null;
  readonly environment: Readonly<Record<string, string>>;
}): WorkAdapter {
  if (!coversSubscription(options.personalHost, 'openai'))
    throw new RouterRefusal('subscription_not_personal', 'work needs a personal subscription');
  const executable = clientPath(options.executable);
  const home = clientPath(options.home);
  return {
    provider: 'openai',
    client: ['codex-cli', executable, home],
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: null },
      providerSession: 'codex-thread',
      confirmedEnd: true,
    },
    async run(input) {
      if (inside(input.tree, home) || inside(home, input.tree) || inside(input.tree, executable))
        throw new RouterRefusal(
          'invalid_request',
          'the worker tree must be separate from the client and subscription home',
        );
      for (const path of input.profile.deny)
        if (!isAbsolute(path) || (await denyPathMissing(path, 'native')))
          throw new RouterRefusal('route_unsupported', 'unavailable worker deny path');
      const env = withoutCurrentDirectoryExecutables({
        ...childEnvironment(options.environment, (name) =>
          /^(?:CODEX_|GIT_|TEMP$|TMP$|TMPDIR$)/iu.test(name),
        ),
        CODEX_HOME: home,
        TEMP: input.scratch,
        TMP: input.scratch,
        TMPDIR: input.scratch,
      });
      const common = {
        executable,
        cwd: input.tree,
        env,
        signal: input.signal,
        deadline: input.deadline,
      };
      await checkLogin(input, common, LOGIN_STATUS);
      const result = await runNativeWork(
        join(input.directory, 'client'),
        {
          ...common,
          args: codexWorkArgs(input),
          input: input.brief,
        },
        input.progress,
        () => input.starting('client'),
      );
      const thread = result.conversation;
      if (input.conversation && thread !== input.conversation)
        return { ...result, conversation: null, cause: result.cause ?? 'invalid_response' };
      if (result.cause !== null || !thread) return result;
      try {
        const evidence = await withinPathControls(input, (signal) =>
          nativeModelEvidence(home, thread, signal),
        );
        if (
          !evidence ||
          evidence.model !== input.model ||
          (evidence.effort !== null && evidence.effort !== input.effort)
        )
          return { ...result, cause: 'model_mismatch' };
      } catch (error) {
        return {
          ...result,
          cause: error instanceof PathResolutionStopped ? error.reason : 'model_mismatch',
        };
      }
      return result;
    },
  };
}
