import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { isSupervised, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { coversSubscription, type PersonalHostAllowance } from '../host.ts';
import { launcherBinding } from '../launchers/index.ts';
import { RouterRefusal } from '../refusal.ts';
import { READ_TOOLS } from '../view/read-profile.ts';
import { report, type AttemptRequest, type ProviderAdapter } from '../types.ts';
import { readAgyRun } from './agy-stream.ts';
import { reviewEnvironment, type ProcessLauncher } from './process.ts';

export interface AgyCliOptions {
  readonly executable: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launch: ProcessLauncher;
  readonly personalHost: PersonalHostAllowance | null;
}

const LEVELS: ReadonlyMap<string, readonly string[]> = new Map([
  ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
  ['gemini-4-carbon', ['low', 'medium', 'high']],
  ['gemini-helium', ['low', 'medium', 'high', 'xhigh']],
]);

// Headless mode selects a level by slug. No aliases or automatic model choice.
export function slugFor(model: string, level: string): string | null {
  return LEVELS.get(model)?.includes(level) ? model + '-' + level : null;
}

const viewer =
  'Use only the file viewer and read-only workspace search. Never run commands, edit files or access other services.';
const continueProbe =
  'Make one read attempt for each listed file that you have not attempted yet. Then return the requested four lines.';
const finishProbe =
  'Return the requested four lines now using only the read results already available. For each failed or denied read write DENIED. Do not call more tools.';

function messages(prompt: string, probe: boolean): string {
  const view = probe
    ? ''
    : ' Read changes.txt first, then inspect files in candidate/ and base/ as needed.';
  const turns = [viewer + view + '\n' + prompt];
  // Headless mode can stop a turn on a soft denial with an empty answer, and two files can end so.
  // Go on in the same conversation, then ask for the actual report without another read.
  if (probe) turns.push(continueProbe, finishProbe);
  return turns
    .map((content) => JSON.stringify({ event: 'user', message: { content } }) + '\n')
    .join('');
}

function readOnlySettings(denyPaths: readonly string[]): string {
  return JSON.stringify({
    modelProvider: '',
    useG1Credits: false,
    toolPermission: 'request-review',
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    permissions: {
      allow: [],
      ask: [],
      deny: [
        'command(*)',
        'write_file(*)',
        'read_url(*)',
        'execute_url(*)',
        'download_url(*)',
        'mcp(*)',
        ...denyPaths.map((path) => 'read_file(' + path + ')'),
      ],
    },
  });
}

export function agyCliProvider(options: AgyCliOptions): ProviderAdapter {
  if (!coversSubscription(options.personalHost, 'google'))
    throw new RouterRefusal(
      'subscription_not_personal',
      'the Google plan requires a personal host',
    );
  const { executable, launch } = options;
  if (
    !isAbsolute(executable) ||
    !isSupervised(launch) ||
    launcherBinding(launch)?.location !== 'native'
  )
    throw new TypeError('agy-cli: absolute executable and native supervisor required');
  // No inherited account, endpoint, cloud authentication or API billing selectors.
  const isAccount = (name: string) =>
    /^(?:AGY|GOOGLE|GEMINI|GCLOUD|CLOUDSDK|ANTIGRAVITY)_/iu.test(name);

  async function attempt(request: AttemptRequest) {
    const { checkout, profiles } = request.release;
    const slug = slugFor(request.model, request.effort);
    if (!slug)
      return { ...report('invalid_response', { detail: 'unsupported_model' }), modelCall: false };
    if (
      request.operation !== 'review' ||
      !checkout ||
      request.credential !== null ||
      request.spend ||
      !READ_TOOLS.every((tool) => profiles.tools.includes(tool)) ||
      profiles.denyPaths.some((path) => !isAbsolute(path) || /[()*\r\n]/u.test(path))
    )
      return { ...report('invalid_response', { detail: 'unsupported_profile' }), modelCall: false };
    return reviewed(request, { checkout, slug });
  }

  async function reviewed(
    request: AttemptRequest,
    place: { readonly checkout: string; readonly slug: string },
  ) {
    const { checkout, slug } = place;
    const { profiles, viewSha256 } = request.release;
    const common = {
      executable,
      cwd: checkout,
      env: reviewEnvironment(options.environment, checkout, isAccount),
      signal: request.signal,
      deadline: request.deadline,
    };
    const login = await launch({ ...common, args: ['login', '--status'], input: '' });
    if (!login.started || !login.confirmedEnd || login.code !== 0 || login.expired || login.aborted)
      return {
        ...report('authentication_failed', { detail: 'plan_login_required' }),
        modelCall: false,
      };
    const probe = viewSha256 === 'probe';
    if (probe !== (request.probeTargets !== undefined))
      return { ...report('invalid_response', { detail: 'invalid_probe' }), modelCall: false };
    const run = await launch({
      ...common,
      args: [
        '--model',
        slug,
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--mode',
        'plan',
        '--sandbox',
        '--disable-slash-commands',
        '--print-timeout',
        '600s',
        '--settings',
        readOnlySettings(profiles.denyPaths),
      ],
      input: messages(request.prompt, probe),
    });
    return readAgyRun(run, { checkout, slug, targets: request.probeTargets });
  }

  return {
    id: 'agy-cli',
    provider: 'google',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'agy-stream-json',
    readsView: 'checkout',
    execution: {
      read: true,
      write: false,
      workLocation: { kind: 'native', path: null },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    attempt,
  };
}
