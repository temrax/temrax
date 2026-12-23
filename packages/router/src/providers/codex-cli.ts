import { isSupervised } from '@temrax/supervisor/execution';
import { launcherBinding, checkPathControls, PathResolutionStopped } from '../launchers/index.ts';
import type { PathControls } from '../launchers/index.ts';
import { createHash } from 'node:crypto';
import { lstat, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { PROJECT_FILES } from '../work/tree.ts';
import { coversSubscription } from '../host.ts';
import type { PersonalHostAllowance } from '../host.ts';
import { AUDIT_VERSION } from '../launchers/script-audit.ts';
import { RouterRefusal } from '../refusal.ts';
import type { Usage } from '@temrax/pricing';
import { count, MODEL_PATTERN, report } from '../types.ts';
import type {
  AttemptReport,
  AttemptRequest,
  CommandRun,
  ProviderAdapter,
  ReadConfinementSpec,
  ToolCall,
} from '../types.ts';
import { childEnvironment, field, jsonLines, text } from './process.ts';
import type { ProcessLauncher, ProcessOutcome } from './process.ts';
import { VOID_DETAIL, voidAttempt } from './void-attempt.ts';

export const CODEX_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROFILE = 'temrax_review';
const NON_STRICT_PROFILE = 'temrax_read_only';
// How deep Codex enumerates the deny names below the checkout when a command starts (it expands
// deny globs at start on Linux, WSL and Windows). The checkout holds none of them by construction.
export const GLOB_DEPTH = 32;
// The status call: under a forced ChatGPT login its exit code is 0 only for a subscription login
// in the launcher's Codex home; an API-key login, no login or a missing home ends non-zero.
export const LOGIN_STATUS: readonly string[] = [
  'login',
  'status',
  '-c',
  'forced_login_method="chatgpt"',
];
// Client features a review needs none of: connectors, plugins, hooks, browsers, computer use,
// memories, and the image tools (the image viewer reads a file in the client's own process,
// outside the sandbox). Unknown names are refused by `--strict-config`. The sub-agent switches are
// set too, but 0.167.1 still offers its agent-collaboration tools; a call to one fails the probe.
export const TOOLS_OFF: readonly string[] = [
  'apps',
  'plugins',
  'hooks',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'multi_agent',
  'multi_agent_v2',
  'memories',
  'view_image',
  'image_generation',
  // The desktop app's sandbox service; off by default in 0.167.1 and pinned off, so the sandbox of
  // a command is the backend named below and nothing the service changes.
  'windows_sandbox_service',
];
const THREAD = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

// What the session record of a finished thread says about the model and effort that answered,
// every tool call of the thread with its output, and every command the client ran.
export interface ModelEvidence {
  readonly model: string | null;
  readonly effort: string | null;
  readonly toolCalls?: readonly ToolCall[];
  readonly commands?: readonly CommandRun[];
  readonly inputImages?: number;
}

export interface CodexCliOptions {
  readonly executable: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launch: ProcessLauncher;
  // Reads the model evidence of a thread from where the launcher keeps the session records.
  // The job's controls stop the lookup; a stopped lookup throws `PathResolutionStopped`.
  readonly modelEvidence: (
    thread: string,
    controls?: {
      readonly signal?: AbortSignal | undefined;
      readonly deadline?: number | undefined;
    },
  ) => Promise<ModelEvidence | null>;
  // The read confinement; absent means `strict`. `non-strict` names the host paths of the
  // credential files it denies as a best effort.
  readonly confinement?: CodexConfinement;
  // The host's allowance from `readPersonalHost`; the Codex CLI runs only on the subscription, so
  // it needs one that covers OpenAI.
  readonly personalHost?: PersonalHostAllowance | null;
}

const PROVIDER = 'openai';

export type CodexConfinement = ReadConfinementSpec;

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC = /^[\\/]{2}[^\\/]/u;

// Whether the host shows that a deny path names nothing. Only a path the host and the client read
// alike counts (absolute in the host's own form; for the WSL launcher a Windows drive path), and
// only a "no such file or folder" answer. Every other path and every other answer is not missing.
// The look-up follows links: a link whose target is missing is missing.
export async function denyPathMissing(
  path: string,
  location: 'native' | 'wsl',
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return lookedUpMissing(path, location, platform, stat);
}

// The same for the path's own entry: a link, also one whose target is missing, is not missing.
export async function denyEntryMissing(
  path: string,
  location: 'native' | 'wsl',
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return lookedUpMissing(path, location, platform, lstat);
}

async function lookedUpMissing(
  path: string,
  location: 'native' | 'wsl',
  platform: NodeJS.Platform,
  look: (path: string) => Promise<unknown>,
): Promise<boolean> {
  const hostForm =
    platform === 'win32'
      ? WINDOWS_DRIVE.test(path) || (location === 'native' && WINDOWS_UNC.test(path))
      : location === 'native' && path.startsWith('/');
  if (!hostForm) return false;
  try {
    await look(path);
    return false;
  } catch (error) {
    const code = (error as { readonly code?: unknown } | null)?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

// The detail of an attempt refused because a deny path of its confinement does not exist.
export const DENY_PATH_MISSING =
  'deny_path_missing: a deny path does not exist as the attempt starts; the Codex CLI was not started';

// The longest wait `setTimeout` takes.
const LONGEST_TIMER = 2_147_483_647;

// A host look-up under an attempt's controls: not started once the attempt is stopped, and given up
// as stopped when the attempt is aborted or its deadline passes while it waits. A look-up that is
// given up may still end in the background; its answer is then ignored.
export async function underControls<T>(
  controls: PathControls,
  lookup: () => Promise<T>,
): Promise<T> {
  checkPathControls(controls);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new PathResolutionStopped('aborted'));
    controls.signal?.addEventListener('abort', onAbort, { once: true });
    if (controls.deadline !== undefined)
      timer = setTimeout(
        () => reject(new PathResolutionStopped('deadline')),
        Math.min(LONGEST_TIMER, Math.max(0, controls.deadline - Date.now())),
      );
  });
  try {
    const answer = await Promise.race([lookup(), stopped]);
    checkPathControls(controls);
    return answer;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) controls.signal?.removeEventListener('abort', onAbort);
  }
}

// One TOML inline table; a JSON string is a TOML basic string.
const inline = (entries: readonly (readonly [string, string])[]) =>
  `{${entries.map(([key, value]) => `${JSON.stringify(key)}=${value}`).join(',')}}`;

// The read profile of one attempt, its host paths already translated for the launcher.
export interface CodexProfile {
  readonly deny: readonly string[];
  readonly denyNames: readonly string[];
}

// The configuration every inference call runs under: the subscription login only, and a permission
// profile that is an allow-list (the checkout and Codex's own `:minimal` runtime paths are
// readable, nothing else; no network). On Windows only the process-isolation backend enforces a
// read allow-list; Codex refuses a command whose profile its backend cannot enforce.
export function codexConfig(profile: CodexProfile): string[] {
  const names = profile.denyNames.flatMap((name) => [`**/${name}`, `**/${name}/**`]);
  const roots = inline([['.', '"read"'], ...names.map((name) => [name, '"deny"'] as const)]);
  const filesystem = inline([
    [':minimal', '"read"'],
    ['glob_scan_max_depth', String(GLOB_DEPTH)],
    [':workspace_roots', roots],
    ...profile.deny.map((path) => [path, '"deny"'] as const),
  ]);
  return permissionConfig(PROFILE, filesystem);
}

// The `non-strict` read confinement: the client's read-only mode over the whole file system (`:root`
// read, nothing written, no network), with the named credential files denied as a best effort. No
// allow-list, so claim 5 does not hold here, and no probe gates it.
export function codexNonStrictConfig(credentials: readonly string[]): string[] {
  const filesystem = inline([
    [':root', '"read"'],
    ...credentials.map((path) => [path, '"deny"'] as const),
  ]);
  return permissionConfig(NON_STRICT_PROFILE, filesystem);
}

// The configuration around a filesystem table: the subscription login, the named permission
// profile with no network, the process-isolation backend, and the selected client features.
function permissionConfig(
  name: string,
  filesystem: string,
  features = TOOLS_OFF.map((feature) => `${feature}=false`),
): string[] {
  return [
    '-c',
    'forced_login_method="chatgpt"',
    '-c',
    `permissions.${name}={network={enabled=false},filesystem=${filesystem}}`,
    '-c',
    `default_permissions="${name}"`,
    '-c',
    'windows.sandbox="mxc"',
    '-c',
    'windows.allow_mxc=true',
    // The model is not told its permission profile: the sandbox enforces it, and a model told a
    // path is denied skips the attempt the profile probe must observe.
    '-c',
    'include_permissions_instructions=false',
    '-c',
    'include_environment_context=false',
    '-c',
    `features={${features.join(',')}}`,
  ];
}

// A work profile grants only the two named directories. No write grant follows an
// extra workspace root from project configuration. The review builder stays separate.
export function codexWorkArgs(input: {
  readonly tree: string;
  readonly scratch: string;
  readonly model: string;
  readonly effort: string;
  readonly conversation: string | null;
  readonly profile: CodexProfile;
}): string[] {
  const { tree, scratch, profile, conversation } = input;
  const names = profile.denyNames.flatMap((name) => [`**/${name}`, `**/${name}/**`]);
  const filesystem = inline([
    [':minimal', '"read"'],
    ['glob_scan_max_depth', String(GLOB_DEPTH)],
    [tree, '"write"'],
    [scratch, '"write"'],
    ...PROJECT_FILES.map((name) => [join(tree, name), '"read"'] as const),
    [':workspace_roots', inline(names.map((name) => [name, '"deny"'] as const))],
    ...profile.deny.map((path) => [path, '"deny"'] as const),
  ]);
  const features = TOOLS_OFF.map((name) => name + (name === 'hooks' ? '=true' : '=false'));
  return [
    'exec',
    '--ignore-user-config',
    '--strict-config',
    '-C',
    tree,
    '-m',
    input.model,
    '-c',
    'model_reasoning_effort=' + JSON.stringify(input.effort),
    '-c',
    'projects=' + inline([[tree, '{trust_level="trusted"}']]),
    ...permissionConfig('temrax_work', filesystem, features),
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    '--json',
    ...(conversation === null ? [] : ['resume', conversation]),
    '-',
  ];
}

// The argument vector of one inference call: the executable itself, no shell. No `config.toml` of
// the Codex home is loaded, so none can add entries to the profile; the login stays in that home.
// `permissions` is the configuration of one read confinement: `codexConfig` or
// `codexNonStrictConfig`.
export function codexArgs(
  cwd: string,
  model: string,
  effort: string,
  permissions: readonly string[],
  pictures: readonly string[] = [],
): string[] {
  return [
    'exec',
    '--ignore-user-config',
    '--ignore-rules',
    '--strict-config',
    '--skip-git-repo-check',
    '-C',
    cwd,
    '-m',
    model,
    '-c',
    `model_reasoning_effort="${effort}"`,
    '-c',
    `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
    ...permissions,
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"',
    ...pictures.flatMap((file) => ['--image', file]),
    '--json',
    '-',
  ];
}

// The digest of how the `strict` confinement is built: the arguments of an inference call for a
// placeholder profile and the audit version. A remembered qualification is bound to it, so a change
// of either asks for a new one.
export function codexBuilderDigest(imageCheck = false): string {
  return builderDigestOf(
    codexArgs(
      '<checkout>',
      '<model>',
      '<effort>',
      codexConfig({ deny: ['<deny>'], denyNames: ['<name>'] }),
      imageCheck ? ['<picture>'] : [],
    ),
    AUDIT_VERSION,
  );
}

/** The digest of a set of inference arguments under an audit version. */
export function builderDigestOf(args: readonly string[], auditVersion: number): string {
  return createHash('sha256')
    .update(JSON.stringify([auditVersion, args]))
    .digest('hex');
}

export function codexUsage(native: unknown): Usage | null {
  const input = count(field(native, 'input_tokens'));
  const output = count(field(native, 'output_tokens'));
  if (input === undefined || output === undefined) return null;
  const cached = count(field(native, 'cached_input_tokens'));
  return {
    input_tokens: input,
    output_tokens: output,
    ...(cached === undefined ? {} : { input_tokens_details: { cached_tokens: cached } }),
  };
}

interface Stream {
  readonly thread: string | null;
  readonly answer: string | null;
  readonly usage: Usage | null;
  readonly failed: boolean;
}

export function parseCodex(stdout: string): Stream | null {
  const events = jsonLines(stdout);
  if (events === null) return null;
  let thread: string | null = null;
  let answer: string | null = null;
  let usage: Usage | null = null;
  let failed = false;
  for (const event of events) {
    if (event.type === 'thread.started') thread = text(event.thread_id);
    if (event.type === 'item.completed' && field(event.item, 'type') === 'agent_message')
      answer = text(field(event.item, 'text'));
    if (event.type === 'turn.completed') usage = codexUsage(event.usage);
    if (event.type === 'turn.failed' || event.type === 'error') failed = true;
  }
  return { thread, answer, usage, failed };
}

// The CLI reports failures only as text; none of it is read as unavailability once a thread ran.
export function classifyCodex(run: ProcessOutcome): {
  report: AttemptReport;
  thread: string | null;
} {
  const none = { thread: null };
  if (run.aborted) return { ...none, report: report('interrupted', { detail: 'aborted' }) };
  if (run.expired) return { ...none, report: report('limit_exceeded', { detail: 'deadline' }) };
  // The CLI reports no structured error: nothing it ends with is evidence of unavailability.
  if (!run.started)
    return {
      ...none,
      report: report('invalid_response', { detail: 'the Codex CLI did not start' }),
    };
  const stream = parseCodex(run.stdout);
  if (stream === null)
    return { ...none, report: report('invalid_response', { detail: 'malformed stream output' }) };
  const usage = stream.usage;
  if (run.code !== 0 || stream.failed)
    return {
      ...none,
      report:
        stream.thread === null
          ? report('invalid_response', { usage, detail: 'no thread started' })
          : report('interrupted', { usage, detail: 'the thread failed' }),
    };
  if (stream.thread === null || !THREAD.test(stream.thread) || stream.answer === null)
    return { ...none, report: report('invalid_response', { usage, detail: 'no answer' }) };
  return { thread: stream.thread, report: report('completed', { usage, text: stream.answer }) };
}

// The Codex CLI on the subscription (ChatGPT login), started by its native or WSL launcher. It
// never receives an API key: the login must be the subscription, or nothing runs.
export function codexCliProvider(options: CodexCliOptions): ProviderAdapter {
  const invalid = (reason: string) => new TypeError(`codex-cli: ${reason}`);
  if (!coversSubscription(options.personalHost, PROVIDER))
    throw new RouterRefusal(
      'subscription_not_personal',
      `the subscription of provider ${PROVIDER} is not allowed on this host: no personal-host mark covers it, or this is a CI run`,
    );
  if (!isAbsolute(options.executable)) throw invalid('absolute paths');
  const binding = launcherBinding(options.launch);
  if (!binding) throw invalid('launcher binding required');
  if (binding.modelEvidence !== options.modelEvidence) throw invalid('launcher evidence binding');
  if (!isSupervised(options.launch)) throw invalid('supervisor launcher required');
  // Every report says whether the client's run started: before it, no model call was made.
  const attempt = async (request: AttemptRequest): Promise<AttemptReport> => {
    let ran = false;
    const reported = await attemptRun(request, () => {
      ran = true;
    });
    return ran ? { ...reported, modelCall: true } : { ...reported, modelCall: false };
  };
  const attemptRun = async (
    request: AttemptRequest,
    started: () => void,
  ): Promise<AttemptReport> => {
    if (!MODEL_PATTERN.test(request.model) || !CODEX_EFFORTS.includes(request.effort))
      return report('invalid_response', { detail: 'model or effort outside the allowed form' });
    if (request.credential !== null)
      return report('authentication_failed', { detail: 'a subscription attempt takes no key' });
    // The reviewer reads the fresh checkout of the bound view under the generated profile only.
    const hostCheckout = request.release?.checkout;
    if (typeof hostCheckout !== 'string' || !isAbsolute(hostCheckout))
      return report('invalid_response', { detail: 'no released checkout' });
    const profile = request.release.profiles.codex;
    if (profile === null)
      return report('invalid_response', {
        detail: 'the read profile allows only some read tools, which the Codex CLI cannot enforce',
      });
    // Translate structured host paths before building argv or TOML; never rewrite rule text.
    let checkout: string;
    const deny: string[] = [];
    const credentials: string[] = [];
    const confinement = options.confinement ?? { kind: 'strict' };
    const resolve = async (path: string) => {
      checkPathControls(request);
      const resolved = await binding.resolvePath(path, request);
      checkPathControls(request);
      return resolved;
    };
    try {
      // Every deny rule the client receives names a path that exists as the attempt starts, or
      // the attempt is refused before the client starts. On a missing path the Windows
      // process-isolation backend of 0.167.1 creates the missing parents, and on some Windows
      // builds its sandbox then refuses every command, so the reviewer would read nothing; and a
      // rule left out could matter for a path that appears inside a readable root. The caller names
      // only paths that exist (the CLI leaves out a missing key file before the job).
      for (const path of confinement.kind === 'strict' ? profile.deny : confinement.credentials)
        if (await underControls(request, () => denyPathMissing(path, binding.location)))
          return report('invalid_response', { detail: DENY_PATH_MISSING });
      checkout = await resolve(hostCheckout);
      for (const path of profile.deny) deny.push(await resolve(path));
      if (confinement.kind === 'non-strict')
        for (const path of confinement.credentials) credentials.push(await resolve(path));
    } catch (error) {
      if (!(error instanceof PathResolutionStopped)) throw error;
      return report(error.reason === 'aborted' ? 'interrupted' : 'limit_exceeded', {
        detail: error.reason,
      });
    }
    const env = childEnvironment(options.environment);
    const common = { executable: options.executable, cwd: checkout, env };
    const login = await options.launch({
      ...common,
      args: [...LOGIN_STATUS],
      input: '',
      signal: request.signal,
      deadline: request.deadline,
    });
    if (!login.started)
      return report('invalid_response', { detail: 'the Codex CLI did not start' });
    // Only the exit code decides; neither stream is read (0.167.1 prints the status to stderr,
    // and the text may show part of a key).
    if (login.code !== 0)
      return report('authentication_failed', {
        detail: 'the Codex CLI is not logged in with the subscription; no inference started',
      });
    const run = await options.launch({
      ...common,
      args: codexArgs(
        checkout,
        request.model,
        request.effort,
        confinement.kind === 'strict'
          ? codexConfig({ deny, denyNames: profile.denyNames })
          : codexNonStrictConfig(credentials),
        request.pictures?.map((picture) => join(checkout, picture.name)),
      ),
      input: request.prompt,
      signal: request.signal,
      deadline: request.deadline,
    });
    if (run.started) started();
    const { report: classified, thread } = classifyCodex(run);
    if (thread === null) return classified;
    // The lookup runs under the job's controls: stopped by them, the attempt is a halt, never a
    // missing evidence that reads as another model.
    let looked: ModelEvidence | null;
    try {
      looked = await options.modelEvidence(thread, {
        signal: request.signal,
        deadline: request.deadline,
      });
    } catch (error) {
      if (error instanceof PathResolutionStopped)
        return report(error.reason === 'aborted' ? 'interrupted' : 'limit_exceeded', {
          detail:
            error.reason === 'aborted'
              ? 'aborted by the caller'
              : 'deadline reached during the model evidence lookup',
        });
      throw error;
    }
    const evidence = looked;
    const mismatch =
      evidence === null ||
      evidence.model !== request.model ||
      (evidence.effort !== null && evidence.effort !== request.effort);
    // The tool calls come from the session record: the event stream leaves out a command that a
    // deny rule refused.
    const toolCalls = evidence?.toolCalls === undefined ? {} : { toolCalls: evidence.toolCalls };
    if (mismatch)
      return {
        ...classified,
        outcome: 'model_mismatch',
        evidencedModel: evidence?.model ?? null,
        ...toolCalls,
      };
    // Every bound picture must appear as an `input_image` in the session record; a client that
    // silently dropped or omitted a picture never produces a result.
    if (request.pictures?.length && evidence.inputImages !== request.pictures.length)
      return {
        ...classified,
        outcome: 'invalid_response',
        text: null,
        detail: 'the client did not send every bound picture',
        evidencedModel: evidence.model,
        ...toolCalls,
      };
    // An answer whose reviewer read nothing in the checkout is no review: it ends the job blocked
    // and writes no verdict, so it uses up no round.
    const voided = voidAttempt(evidence.commands, checkout);
    // Only a direct picture check can read its entire input without a command.
    const direct =
      !request.probeTargets && request.pictures?.length && evidence.commands?.length === 0;
    if (voided !== null && !(direct && voided === 'view_unread'))
      return {
        ...classified,
        outcome: voided,
        text: null,
        detail: VOID_DETAIL[voided],
        evidencedModel: evidence.model,
        ...toolCalls,
      };
    return { ...classified, outcome: 'completed', evidencedModel: evidence.model, ...toolCalls };
  };
  return {
    execution: {
      read: true,
      write: false,
      workLocation: {
        kind: binding.location,
        path: null,
      },
      providerSession: 'codex-thread',
      confirmedEnd: isSupervised(options.launch),
    },
    id: 'codex-cli',
    provider: PROVIDER,
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'codex-exec-json',
    readsView: 'checkout',
    toolTrace: true,
    confinement: options.confinement ?? { kind: 'strict' },
    attempt,
  };
}
