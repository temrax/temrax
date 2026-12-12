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
import type { WorkAdapter } from './turn.ts';

function clientPath(path: string): string {
  try {
    if (isAbsolute(path)) return realpathSync.native(path);
  } catch {
    // A missing client or home cannot identify a subscription session.
  }
  throw new RouterRefusal('invalid_request', 'the worker needs existing absolute client paths');
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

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
      const env = {
        ...childEnvironment(options.environment, (name) =>
          /^(?:CODEX_|GIT_|TEMP$|TMP$|TMPDIR$)/iu.test(name),
        ),
        CODEX_HOME: home,
        TEMP: input.scratch,
        TMP: input.scratch,
        TMPDIR: input.scratch,
      };
      const common = {
        executable,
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
      if (login.aborted || login.expired)
        throw new RouterRefusal(login.aborted ? 'aborted' : 'deadline', 'login was interrupted');
      if (!login.started || login.code !== 0)
        throw new RouterRefusal('authentication_failed', 'the subscription login check failed');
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
