// Whether a vendor accepts an API key: one call that lists its models and uses no tokens. The key
// goes only to the fixed address of the vendor and is never sent on to where an answer points.
import { ANTHROPIC_ENDPOINT } from './providers/claude-cli.ts';
import { GEMINI_BASE_URL } from './providers/gemini-api.ts';
import { DEFAULT_BASE_URL } from './providers/openai-responses-api.ts';
import type { Transport } from './providers/openai-responses-api.ts';
import { field } from './providers/process.ts';
import type { Secret } from './secret.ts';

const LISTS = {
  anthropic: {
    url: `${ANTHROPIC_ENDPOINT}v1/models?limit=1`,
    headers: (key: string) => ({ 'x-api-key': key, 'anthropic-version': '2026-10-21' }),
    listKey: 'data',
    entryKey: 'id',
  },
  google: {
    url: `${GEMINI_BASE_URL}/models?pageSize=1`,
    headers: (key: string) => ({ 'x-goog-api-key': key }),
    listKey: 'models',
    entryKey: 'name',
  },
  openai: {
    url: `${DEFAULT_BASE_URL}/models`,
    headers: (key: string) => ({ Authorization: `Bearer ${key}` }),
    listKey: 'data',
    entryKey: 'id',
  },
} satisfies Record<
  string,
  {
    url: string;
    headers: (key: string) => Record<string, string>;
    listKey: string;
    entryKey: string;
  }
>;

export type ConnectionProvider = keyof typeof LISTS;

export interface Connection {
  /** `unconfirmed`: no answer, or one that says nothing about the key. */
  readonly state: 'connected' | 'refused' | 'unconfirmed';
  readonly host: string;
  /** The HTTP status, `null` without an answer. */
  readonly status: number | null;
}

const ANSWER_MS = 15_000;

// The call is always the same and only the key changes, so these are about the key or its account.
const REFUSALS = [400, 401, 403];

export async function checkConnection(
  provider: ConnectionProvider,
  key: Secret,
  transport: Transport,
  answerMs = ANSWER_MS,
): Promise<Connection> {
  const { url, headers, listKey, entryKey } = LISTS[provider];
  const { host } = new URL(url);
  try {
    const response = await transport(url, {
      method: 'GET',
      headers: headers(key.reveal()),
      redirect: 'error',
      signal: AbortSignal.timeout(answerMs),
    });
    const { status } = response;
    // The text of any other answer is not read: it could repeat the key.
    if (status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return { state: REFUSALS.includes(status) ? 'refused' : 'unconfirmed', host, status };
    }
    // A page that stands between here and the vendor also answers 200.
    const list = await response.json().catch(() => null);
    const entries = field(list, listKey);
    const isList =
      Array.isArray(entries) &&
      entries.every((entry) => {
        const value = field(entry, entryKey);
        return typeof value === 'string' && value.trim() !== '';
      });
    return { state: isList ? 'connected' : 'unconfirmed', host, status };
  } catch {
    return { state: 'unconfirmed', host, status: null };
  }
}
