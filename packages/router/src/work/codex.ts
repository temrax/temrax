import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { coversSubscription, type PersonalHostAllowance } from '../host.ts';
import { nativeModelEvidence } from '../launchers/evidence.ts';
import { PathResolutionStopped, withinPathControls } from '../launchers/index.ts';
import { codexWorkArgs, denyPathMissing, LOGIN_STATUS } from '../providers/codex-cli.ts';
import { childEnvironment } from '../providers/process.ts';
import { RouterRefusal } from '../refusal.ts';
import { runNativeWork } from './native.ts';
import { stopped } from './stream.ts';
import type { WorkAdapter } from './turn.ts';

export function codexWorker(options: {
  readonly executable: string;
  readonly home: string;
  readonly personalHost: PersonalHostAllowance | null;
  readonly environment: Readonly<Record<string, string>>;
}): WorkAdapter {
  if (!coversSubscription(options.personalHost, 'openai'))
    throw new RouterRefusal('subscription_not_personal', 'work needs a personal subscription');
  if (!isAbsolute(options.executable) || !isAbsolute(options.home))
    throw new RouterRefusal('invalid_request', 'the worker requires absolute paths');
  return {
    provider: 'openai',
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: null },
      providerSession: 'codex-thread',
      confirmedEnd: true,
    },
    async run(input) {
      const home = relative(input.tree, realpathSync.native(options.home));
      if (!isAbsolute(home) && home !== '..' && !home.startsWith('..' + sep))
        throw new RouterRefusal(
          'invalid_request',
          'the subscription home must be outside the tree',
        );
      for (const path of input.profile.deny)
        if (!isAbsolute(path) || (await denyPathMissing(path, 'native')))
          throw new RouterRefusal('route_unsupported', 'unavailable worker deny path');
      const env = {
        ...childEnvironment(options.environment, (name) =>
          /^(?:CODEX_|GIT_|TEMP$|TMP$|TMPDIR$)/iu.test(name),
        ),
        CODEX_HOME: options.home,
        TEMP: input.scratch,
        TMP: input.scratch,
        TMPDIR: input.scratch,
      };
      const common = {
        executable: options.executable,
        cwd: input.tree,
        env,
        signal: input.signal,
        deadline: input.deadline,
      };
      input.starting('login');
      const login = await nativeExecution(join(input.directory, 'login'))({
        ...common,
        args: LOGIN_STATUS,
        input: '',
      });
      if (!login.confirmedEnd) throw new UnconfirmedEnd();
      if (login.aborted || login.expired) return stopped(login.aborted ? 'aborted' : 'deadline');
      if (!login.started || login.code !== 0) return stopped('authentication_failed');
      input.starting('client');
      const result = await runNativeWork(
        join(input.directory, 'client'),
        {
          ...common,
          args: codexWorkArgs(input),
          input: input.brief,
        },
        input.progress,
      );
      if (result.cause !== null) return result;
      const thread = result.conversation;
      if (!thread || (input.conversation !== null && thread !== input.conversation))
        return { ...result, conversation: null, cause: 'invalid_response' };
      try {
        const evidence = await withinPathControls(input, (signal) =>
          nativeModelEvidence(options.home, thread, signal),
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
