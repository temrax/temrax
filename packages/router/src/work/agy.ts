import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { coversSubscription, type PersonalHostAllowance } from '../host.ts';
import { slugFor } from '../providers/agy-cli.ts';
import { childEnvironment } from '../providers/process.ts';
import { RouterRefusal } from '../refusal.ts';
import { agyStream, counters } from './agy-stream.ts';
import { withoutCurrentDirectoryExecutables } from './environment.ts';
import { writePrivate } from './files.ts';
import { checkLogin, clientPath, inside, runNativeWork } from './native.ts';
import type { WorkAdapter, WorkerInput } from './turn.ts';

const BASELINE = 'agy-usage';

function priorUsage(directory: string, conversation: string | null) {
  if (conversation === null) return null;
  try {
    const file = join(directory, BASELINE);
    if (lstatSync(file).isFile()) {
      const snapshot = counters(JSON.parse(readFileSync(file, 'utf8')));
      if (snapshot?.conversation_id === conversation) return snapshot;
    }
  } catch {
    // A missing or partial snapshot cannot prove the last billed turn.
  }
  throw new RouterRefusal('continuation_invalid', 'missing session counters');
}

function settings(input: WorkerInput) {
  const deny = input.profile.deny.map((path) => 'read_file(' + path + ')');
  writePrivate(
    input.directory,
    'settings.json',
    JSON.stringify({
      toolPermission: 'proceed-in-sandbox',
      allowNonWorkspaceAccess: false,
      enableTerminalSandbox: true,
      modelProvider: '',
      useG1Credits: false,
      permissions: {
        allow: [],
        ask: [],
        deny: ['read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)', ...deny],
      },
    }),
  );
  return join(input.directory, 'settings.json');
}

export function agyWorker(options: {
  readonly executable: string;
  readonly personalHost: PersonalHostAllowance | null;
  readonly environment: Readonly<Record<string, string>>;
}): WorkAdapter {
  if (!coversSubscription(options.personalHost, 'google'))
    throw new RouterRefusal('subscription_not_personal', 'work needs a personal subscription');
  const executable = clientPath(options.executable);
  return {
    provider: 'google',
    client: ['agy-cli', executable],
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: null },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    async run(input) {
      const slug = slugFor(input.model, input.effort);
      if (!slug || inside(input.tree, executable))
        throw new RouterRefusal('invalid_request', 'invalid native work client or profile');
      const directory = input.sessionDirectory ?? input.directory;
      const previous = priorUsage(directory, input.conversation);
      const stream = agyStream(input, slug, previous);
      const file = settings(input);
      const env = withoutCurrentDirectoryExecutables({
        ...childEnvironment(options.environment, (name) =>
          /^(?:(?:AGY|GOOGLE|GEMINI|GCLOUD|CLOUDSDK|ANTIGRAVITY|GIT|CODEX)_|TEMP$|TMP$|TMPDIR$)/iu.test(
            name,
          ),
        ),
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
      await checkLogin(input, common, ['login', '--status']);
      // Under the tree lock consume the previous checkpoint before launching.
      // An interrupted or ambiguous turn must never reuse a stale balance.
      if (previous) renameSync(join(directory, BASELINE), join(input.directory, 'previous-usage'));
      const result = await runNativeWork(
        join(input.directory, 'client'),
        {
          ...common,
          args: [
            '-p',
            '',
            '--model',
            slug,
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--mode',
            'accept-edits',
            '--sandbox',
            '--disable-slash-commands',
            '--print-timeout',
            Math.max(1, Math.ceil((input.deadline - Date.now()) / 1000)) + 's',
            '--settings',
            file,
            ...(input.conversation ? ['--conversation', input.conversation] : []),
          ],
          input: JSON.stringify({ event: 'user', message: { content: input.brief } }) + '\n',
        },
        input.progress,
        () => input.starting('client'),
        undefined,
        stream,
      );
      if (result.cause !== null) return { ...result, conversation: null };
      try {
        writePrivate(directory, BASELINE, JSON.stringify(stream.snapshot()));
      } catch {
        return { ...result, conversation: null, cause: 'invalid_response' };
      }
      return result;
    },
  };
}
