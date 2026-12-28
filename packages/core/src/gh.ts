// The shared GitHub transport: the `gh` CLI with an argument vector the adapter built,
// never a shell. `gh` authenticates itself; the adapter never reads, stores or passes a token.
import { spawn } from 'node:child_process';

/** Closed failure classification of a `gh` call; raw stderr never leaves this module. */
export type GhFailure = 'auth' | 'network' | 'proxy_auth' | 'sso' | 'rate_limit';

export interface GhDiagnosis {
  readonly failure?: GhFailure;
  /** Earliest UTC retry timestamp rounded up to the whole minute (`YYYY-MM-DDTHH:MM:00Z`), if known. */
  readonly retryAfter?: string;
}

export interface GhAnswer {
  /** The exit code; `null` when the call was stopped or its output passed the limit. */
  readonly exit: number | null;
  readonly stdout: Uint8Array;
  /** Closed diagnosis when `gh` clearly proved auth, network, or rate-limit failure. */
  readonly failure?: GhFailure;
  /** Earliest UTC retry timestamp rounded up to the whole minute (`YYYY-MM-DDTHH:MM:00Z`), if known. */
  readonly retryAfter?: string;
  /** `true` when stdout exceeded the caller's byte limit and the runner stopped reading. */
  readonly oversized?: boolean;
}
/**
 * Runs `gh` once with `args`, writes `input` to its stdin and returns its exit code and stdout of
 * at most `limit` bytes. Stderr is classified internally into a closed cause and never returned.
 */
export interface GhRunner {
  run(args: readonly string[], input: Uint8Array | null, limit: number): Promise<GhAnswer>;
}
export interface GhCommandOptions {
  /** The program; `gh` found on `PATH` unless trusted configuration names another. */
  readonly program?: string;
  /** Fixed leading arguments of the program, for example a script path for a stand-in. */
  readonly prefix?: readonly string[];
  /** Milliseconds before the call is stopped. */
  readonly timeout?: number;
  /** Monotonic milliseconds; `performance.now` unless a test fixes the clock. */
  readonly clock?: () => number;
  /** Wall-clock milliseconds for relative `Retry-After` headers; `Date.now` unless a test fixes it. */
  readonly now?: () => number;
}

const STDERR_LIMIT = 8192;
const HEADER_LIMIT = 16_384;
// Match the 1 MiB GraphQL answer cap so large responses with GraphQL errors stay classified.
const STDOUT_INSPECT_LIMIT = 1024 * 1024;
const PROXY_AUTH_STDERR = /\b(?:proxy authentication required|http 407)\b/iu;
const SSO_HEADER = /(?:^|[\r\n])\s*x-github-sso\s*:\s*required\b/imu;
const SSO_TEXT = /\b(?:organization saml enforcement|saml sso|single sign-on)\b/iu;
const AUTH_STDERR =
  /\b(?:not logged into|gh auth login|authentication required|bad credentials|http 401)\b/iu;
const NETWORK_STDERR =
  /\b(?:error connecting to|check your internet connection|no such host|temporary failure in name resolution|name or service not known|network is unreachable|network is down|no route to host|connection refused|connection reset by peer|dial tcp|i\/o timeout|failed to connect|tls handshake timeout|could not resolve host|wsarecv|wsasend|getaddrinfo|connectex|unexpected eof)\b/iu;
const RATE_LIMIT_TEXT =
  /\b(?:api rate limit exceeded|rate limit exceeded|secondary rate limit|abuse detection mechanism|too many requests|http 429|rate_limited)\b/iu;
const HTTP_STATUS = /^HTTP\/[\d.]+\s+(\d{3})\b/u;
const REMAINING_HEADER = /(?:^|[\r\n])\s*x-ratelimit-remaining\s*:\s*(\d{1,12})(?:\s|$)/imu;
const RESET_HEADER = /(?:^|[\r\n])\s*x-ratelimit-reset\s*:\s*(\d{9,12})(?:\s|$)/imu;
const RETRY_AFTER_SECONDS = /(?:^|[\r\n])\s*retry-after\s*:\s*(\d{1,6})(?:\s|$)/imu;
const RETRY_AFTER_DATE =
  /(?:^|[\r\n])\s*retry-after\s*:\s*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)(?:\s|$)/imu;

function roundUpMinuteIso(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  const rounded = Math.ceil(ms / 60_000) * 60_000;
  const iso = new Date(rounded).toISOString();
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/u.test(iso)
    ? iso.replace('.000Z', 'Z')
    : undefined;
}

function extractRetryAfter(
  text: string,
  parsed: Record<string, unknown> | null,
  nowMs: number,
  primaryConstrained: boolean,
): string | undefined {
  const candidates: number[] = [];
  if (primaryConstrained) {
    const reset = RESET_HEADER.exec(text);
    if (reset) {
      const epoch = Number(reset[1]);
      if (Number.isSafeInteger(epoch) && epoch >= 1_000_000_000) candidates.push(epoch * 1000);
    }
    if (parsed !== null) {
      const jsonReset = parsed['reset'];
      if (
        typeof jsonReset === 'number' &&
        Number.isSafeInteger(jsonReset) &&
        jsonReset >= 1_000_000_000
      ) {
        candidates.push(jsonReset * 1000);
      }
    }
  }
  const secs = RETRY_AFTER_SECONDS.exec(text);
  if (secs) {
    const delta = Number(secs[1]);
    if (Number.isSafeInteger(delta) && delta >= 0)
      candidates.push(nowMs + Math.max(1, delta) * 1000);
  }
  const dateHeader = RETRY_AFTER_DATE.exec(text);
  if (dateHeader) {
    const parsedMs = Date.parse(dateHeader[1]!);
    if (Number.isFinite(parsedMs)) candidates.push(parsedMs);
  }
  if (parsed !== null) {
    const jsonRetry = parsed['retry_after'];
    if (
      typeof jsonRetry === 'number' &&
      Number.isSafeInteger(jsonRetry) &&
      jsonRetry >= 0 &&
      jsonRetry <= 86_400
    ) {
      candidates.push(nowMs + Math.max(1, jsonRetry) * 1000);
    }
  }
  if (candidates.length === 0) return undefined;
  return roundUpMinuteIso(Math.max(...candidates));
}

function isGraphQlRateLimited(parsed: Record<string, unknown>): boolean {
  const errors = parsed['errors'];
  if (!Array.isArray(errors)) return false;
  return errors.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      ((entry as Record<string, unknown>)['type'] === 'RATE_LIMITED' ||
        (entry as Record<string, unknown>)['code'] === 'RATE_LIMITED' ||
        (typeof (entry as Record<string, unknown>)['message'] === 'string' &&
          RATE_LIMIT_TEXT.test((entry as Record<string, unknown>)['message'] as string))),
  );
}

function isGraphQlSso(parsed: Record<string, unknown>, hasSsoHeader: boolean): boolean {
  const errors = parsed['errors'];
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.some((entry) => {
    if (typeof entry !== 'object' || entry === null) return false;
    const record = entry as Record<string, unknown>;
    if (typeof record['message'] === 'string' && SSO_TEXT.test(record['message'])) return true;
    return hasSsoHeader && record['type'] === 'FORBIDDEN';
  });
}

/** Splits an optional HTTP response header block emitted by `gh api --include` from the body. */
function splitHttpResponse(
  raw: Buffer,
  bodyLimit: number,
): { readonly headers: string; readonly body: Uint8Array } | null {
  if (
    raw.length < 5 ||
    raw[0] !== 0x48 || // H
    raw[1] !== 0x54 || // T
    raw[2] !== 0x54 || // T
    raw[3] !== 0x50 || // P
    raw[4] !== 0x2f // /
  ) {
    return raw.length <= bodyLimit ? { headers: '', body: new Uint8Array(raw) } : null;
  }
  const scanLimit = Math.min(raw.length, HEADER_LIMIT);
  let sep = -1;
  let sepLen = 0;
  for (let i = 0; i < scanLimit; i++) {
    if (
      i + 3 < scanLimit &&
      raw[i] === 0x0d &&
      raw[i + 1] === 0x0a &&
      raw[i + 2] === 0x0d &&
      raw[i + 3] === 0x0a
    ) {
      sep = i;
      sepLen = 4;
      break;
    }
    if (i + 1 < scanLimit && raw[i] === 0x0a && raw[i + 1] === 0x0a) {
      sep = i;
      sepLen = 2;
      break;
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  if (sep === -1) {
    if (raw.length > HEADER_LIMIT) return null;
    return { headers: decoder.decode(raw), body: new Uint8Array() };
  }
  const body = raw.subarray(sep + sepLen);
  if (body.length > bodyLimit) return null;
  return { headers: decoder.decode(raw.subarray(0, sep)), body: new Uint8Array(body) };
}

/** Classifies a `gh` result into a closed cause and optional rounded UTC retry time without exposing raw `gh` text. */
export function classifyGhResult(
  exit: number | null,
  stdout: Uint8Array,
  stderr: Uint8Array = new Uint8Array(),
  nowMs: number = Date.now(),
  headers: string = '',
): GhDiagnosis {
  if (exit === null) return {};
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const outText = stdout.byteLength <= STDOUT_INSPECT_LIMIT ? decoder.decode(stdout).trim() : '';
  let parsed: Record<string, unknown> | null = null;
  if (outText.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(outText);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      /* Ignore non-JSON stdout. */
    }
  }
  const errText = decoder.decode(stderr.subarray(0, STDERR_LIMIT));
  const combinedHeaders = `${headers}\n${errText}\n${outText.slice(0, HEADER_LIMIT)}`;
  const statusMatch = HTTP_STATUS.exec(headers.trimStart());
  const httpStatus = statusMatch === null ? null : Number(statusMatch[1]);
  const remainingMatch = REMAINING_HEADER.exec(combinedHeaders);
  const remaining = remainingMatch === null ? null : Number(remainingMatch[1]);
  const hasRetryAfter =
    RETRY_AFTER_SECONDS.test(combinedHeaders) || RETRY_AFTER_DATE.test(combinedHeaders);
  // Only honor x-ratelimit-reset when the primary pool is actually exhausted (remaining === 0)
  // or when remaining was omitted without a secondary-only signal.
  const primaryConstrained =
    remaining === 0 || (remaining === null && !/secondary rate limit/iu.test(combinedHeaders));

  const hasSsoHeader = SSO_HEADER.test(headers);
  const graphQlLimited = parsed !== null && isGraphQlRateLimited(parsed);
  const graphQlSso = parsed !== null && isGraphQlSso(parsed, hasSsoHeader);
  if (exit === 0) {
    if (graphQlLimited) {
      const retryAfter = extractRetryAfter(combinedHeaders, parsed, nowMs, primaryConstrained);
      return retryAfter === undefined
        ? { failure: 'rate_limit' }
        : { failure: 'rate_limit', retryAfter };
    }
    if (graphQlSso) return { failure: 'sso' };
    return {};
  }

  const headerRateLimited =
    httpStatus === 429 || (httpStatus === 403 && (remaining === 0 || hasRetryAfter));
  const jsonRateLimited =
    graphQlLimited ||
    (parsed !== null &&
      (parsed['status'] === '429' ||
        parsed['status'] === 429 ||
        (typeof parsed['message'] === 'string' && RATE_LIMIT_TEXT.test(parsed['message']))));
  const stderrRateLimited =
    RATE_LIMIT_TEXT.test(errText) ||
    (remaining === 0 && /\b(?:403|429|forbidden|rate)\b/iu.test(combinedHeaders));
  if (headerRateLimited || jsonRateLimited || stderrRateLimited) {
    const retryAfter = extractRetryAfter(combinedHeaders, parsed, nowMs, primaryConstrained);
    return retryAfter === undefined
      ? { failure: 'rate_limit' }
      : { failure: 'rate_limit', retryAfter };
  }

  // Test proxy 407 before auth because "Proxy Authentication Required" matches "authentication required".
  if (
    httpStatus === 407 ||
    PROXY_AUTH_STDERR.test(errText) ||
    (parsed !== null && (parsed['status'] === '407' || parsed['status'] === 407))
  ) {
    return { failure: 'proxy_auth' };
  }

  // Test organization SAML/SSO refusal before generic 403 or auth checks so GitHub's own refusal is named.
  if (
    hasSsoHeader ||
    SSO_TEXT.test(errText) ||
    graphQlSso ||
    (parsed !== null && typeof parsed['message'] === 'string' && SSO_TEXT.test(parsed['message']))
  ) {
    return { failure: 'sso' };
  }

  if (exit === 4 || httpStatus === 401) return { failure: 'auth' };
  if (
    parsed !== null &&
    (parsed['status'] === '401' ||
      parsed['status'] === 401 ||
      parsed['message'] === 'Bad credentials' ||
      parsed['message'] === 'Requires authentication')
  ) {
    return { failure: 'auth' };
  }
  const network = NETWORK_STDERR.test(errText);
  if (AUTH_STDERR.test(errText) && !network) return { failure: 'auth' };
  if (outText === '' && network) return { failure: 'network' };
  return {};
}

/** Classifies a non-zero `gh` result into a closed cause without exposing raw `gh` text. */
export function classifyGhFailure(
  exit: number | null,
  stdout: Uint8Array,
  stderr: Uint8Array = new Uint8Array(),
): GhFailure | undefined {
  return classifyGhResult(exit, stdout, stderr).failure;
}

// Variables that would move a call to another host or repository, or write traffic to stderr.
const droppedVariables = new Set(['GH_HOST', 'GH_REPO', 'GH_DEBUG', 'DEBUG']);

/** The child environment: the caller's, without the dropped variables, never prompting. */
export function ghEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const environment: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && !droppedVariables.has(name.toUpperCase())) environment[name] = value;
  return Object.assign(environment, {
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  });
}

/** A `GhRunner` that starts the program directly with the adapter's argument vector. */
export function ghCommand(options: GhCommandOptions = {}): GhRunner {
  const {
    program = 'gh',
    prefix = [],
    timeout = 120_000,
    clock = () => performance.now(),
    now = () => Date.now(),
  } = options;
  return Object.freeze<GhRunner>({
    run: (args, input, limit) =>
      new Promise<GhAnswer>((resolve) => {
        const chunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        const began = clock();
        const none: GhAnswer = Object.freeze({ exit: null, stdout: new Uint8Array() });
        const oversized: GhAnswer = Object.freeze({
          exit: null,
          stdout: new Uint8Array(),
          oversized: true,
        });
        const includesHeaders = args.includes('--include') || args.includes('-i');
        const readLimit = includesHeaders ? limit + HEADER_LIMIT : limit;
        let size = 0;
        let errSize = 0;
        let settled = false;
        let child: ReturnType<typeof spawn>;
        // The call settles once: at its end, or as no answer at its limit, whatever still holds
        // its pipes (a grandchild may keep stdout or stderr open long after the program ended).
        const settle = (answer: GhAnswer) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(answer);
        };
        const stop = (answer: GhAnswer = none) => {
          settle(answer);
          child.kill('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        try {
          child = spawn(program, [...prefix, ...args], {
            env: ghEnvironment(process.env),
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
        } catch {
          resolve(none);
          return;
        }
        const timer = setTimeout(() => stop(none), timeout);
        child.stdout!.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > readLimit) stop(oversized);
          else chunks.push(chunk);
        });
        child.stderr!.on('data', (chunk: Buffer) => {
          if (errSize >= STDERR_LIMIT) return;
          const kept = chunk.subarray(0, STDERR_LIMIT - errSize);
          errSize += kept.length;
          errChunks.push(kept);
        });
        child.stdout!.on('error', () => settle(none));
        child.stderr!.on('error', () => {});
        child.stdin!.on('error', () => {});
        child.stdin!.end(input ?? undefined);
        // A program that cannot start, or a pipe that fails, is a failed call; a later `close`
        // cannot turn it into an answer.
        child.on('error', () => settle(none));
        child.on('close', (code) => {
          // An answer that ends at or after the limit is no answer, however complete it looks.
          if (code === null || clock() - began >= timeout) settle(none);
          else {
            const raw = Buffer.concat(chunks);
            let stdout: Uint8Array;
            let headers = '';
            if (includesHeaders) {
              const split = splitHttpResponse(raw, limit);
              if (split === null) {
                settle(oversized);
                return;
              }
              stdout = split.body;
              headers = split.headers;
            } else {
              stdout = new Uint8Array(raw);
            }
            const diagnosis = classifyGhResult(
              code,
              stdout,
              Buffer.concat(errChunks),
              now(),
              headers,
            );
            settle({
              exit: code,
              stdout,
              ...(diagnosis.failure === undefined ? {} : { failure: diagnosis.failure }),
              ...(diagnosis.retryAfter === undefined ? {} : { retryAfter: diagnosis.retryAfter }),
            });
          }
        });
      }),
  });
}
