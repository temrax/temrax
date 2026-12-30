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

export interface VendorModel {
  /** Bare exact model ID as accepted by the vendor (never prefixed with `models/`). */
  readonly name: string;
  /** Confirmed effort levels (`[]` = confirmed none; `null` = not stated by the vendor). */
  readonly efforts: readonly string[] | null;
  readonly effortBasis: 'source' | 'unknown';
}

export type VendorModelList =
  | {
      readonly state: 'connected';
      readonly host: string;
      readonly status: 200;
      readonly models: readonly VendorModel[];
    }
  | {
      readonly state: 'refused' | 'unconfirmed';
      readonly host: string;
      readonly status: number | null;
      readonly models: null;
    };

export interface FetchVendorModelsOptions {
  readonly answerMs?: number;
  readonly nowMs?: number;
  readonly maxPages?: number;
}

const DEFAULT_MAX_PAGES = 25;
const MODEL_NAME = /^[^\s\p{Cc}]{1,200}$/u;
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,31}$/u;
// Unambiguously non-text OpenAI model families (embeddings, speech, image, video, moderation, legacy completions).
const OPENAI_NON_TEXT =
  /^(?:text-embedding|embedding|whisper|tts|dall-e|gpt-image|chatgpt-image|omni-moderation|text-moderation|sora|babbage|davinci)|(?:^|[-_])(?:audio|realtime|transcribe|tts|embedding|image|moderation)(?:[-_]|$)/iu;

function parseEffortList(value: unknown): readonly string[] | null | 'invalid' {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return 'invalid';
  const levels: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !EFFORT_NAME.test(item)) return 'invalid';
    if (!levels.includes(item)) levels.push(item);
  }
  return levels;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function anthropicEntry(entry: unknown): VendorModel | null | 'invalid' {
  const id = field(entry, 'id');
  if (typeof id !== 'string' || !MODEL_NAME.test(id)) return 'invalid';
  const retired = field(entry, 'retired');
  if (retired !== undefined && typeof retired !== 'boolean') return 'invalid';
  if (retired === true) return null;
  const capabilities = field(entry, 'capabilities');
  if (capabilities !== undefined && capabilities !== null && !isPlainObject(capabilities))
    return 'invalid';
  const textCap = field(capabilities, 'text');
  if (textCap !== undefined) {
    if (typeof textCap === 'boolean') {
      if (!textCap) return null;
    } else if (isPlainObject(textCap)) {
      const textSupported = field(textCap, 'supported');
      if (textSupported !== undefined && typeof textSupported !== 'boolean') return 'invalid';
      if (textSupported === false) return null;
    } else {
      return 'invalid';
    }
  }
  const effort = field(capabilities, 'effort');
  if (effort !== undefined && !isPlainObject(effort)) return 'invalid';
  const capLevels = parseEffortList(field(effort, 'supported_levels'));
  if (capLevels === 'invalid') return 'invalid';
  const topLevels = parseEffortList(field(entry, 'supported_effort_levels'));
  if (topLevels === 'invalid') return 'invalid';
  const supported = capLevels ?? topLevels;
  if (supported !== null) return { name: id, efforts: supported, effortBasis: 'source' };
  const effortSupported = field(effort, 'supported');
  if (effortSupported !== undefined && typeof effortSupported !== 'boolean') return 'invalid';
  if (effortSupported === false) return { name: id, efforts: [], effortBasis: 'source' };
  const thinking = field(capabilities, 'thinking');
  if (thinking !== undefined && !isPlainObject(thinking)) return 'invalid';
  const thinkingSupported = field(thinking, 'supported');
  if (thinkingSupported !== undefined && typeof thinkingSupported !== 'boolean') return 'invalid';
  if (effortSupported !== true && thinkingSupported === false)
    return { name: id, efforts: [], effortBasis: 'source' };
  return { name: id, efforts: null, effortBasis: 'unknown' };
}

function openAiEntry(entry: unknown, nowMs: number): VendorModel | null | 'invalid' {
  const id = field(entry, 'id');
  if (typeof id !== 'string' || !MODEL_NAME.test(id)) return 'invalid';
  const shutdown = field(entry, 'shutdown_date');
  if (shutdown !== undefined && shutdown !== null && typeof shutdown !== 'string') return 'invalid';
  if (typeof shutdown === 'string' && shutdown !== '') {
    const parsed = Date.parse(shutdown);
    if (!Number.isFinite(parsed)) return 'invalid';
    if (parsed <= nowMs) return null;
  }
  // For `ft:<base>:<org>:<suffix>:<id>`, classify only the base model so custom suffixes like `my-image-assistant` stay.
  const baseId = /^ft:/iu.test(id) ? (id.split(':')[1] ?? '') : id;
  if (OPENAI_NON_TEXT.test(baseId)) return null;
  return { name: id, efforts: null, effortBasis: 'unknown' };
}

function googleEntry(entry: unknown): VendorModel | null | 'invalid' {
  const rawName = field(entry, 'name');
  if (typeof rawName !== 'string' || rawName !== rawName.trim()) return 'invalid';
  const name = rawName.replace(/^models\//u, '');
  if (!MODEL_NAME.test(name)) return 'invalid';
  const methods = field(entry, 'supportedGenerationMethods');
  if (
    methods !== undefined &&
    (!Array.isArray(methods) || !methods.every((item) => typeof item === 'string'))
  )
    return 'invalid';
  if (!Array.isArray(methods) || !methods.includes('generateContent')) return null;
  const thinking = field(entry, 'thinking');
  if (thinking !== undefined && typeof thinking !== 'boolean') return 'invalid';
  if (thinking === false) return { name, efforts: [], effortBasis: 'source' };
  return { name, efforts: null, effortBasis: 'unknown' };
}

function pageUrl(provider: ConnectionProvider, cursor: string | null): string {
  if (provider === 'anthropic') {
    const base = `${ANTHROPIC_ENDPOINT}v1/models?limit=1000`;
    return cursor === null ? base : `${base}&after_id=${encodeURIComponent(cursor)}`;
  }
  if (provider === 'google') {
    const base = `${GEMINI_BASE_URL}/models?pageSize=1000`;
    return cursor === null ? base : `${base}&pageToken=${encodeURIComponent(cursor)}`;
  }
  const base = `${DEFAULT_BASE_URL}/models`;
  return cursor === null ? base : `${base}?after=${encodeURIComponent(cursor)}`;
}

/**
 * Fetches all pages of a vendor's model list over its fixed HTTPS endpoint using the supplied key
 * without sending tokens or following redirects. Returns only bare text-capable model names and any
 * vendor-stated effort information; never returns a partial list on a broken page, loop, or error.
 */
export async function fetchVendorModels(
  provider: ConnectionProvider,
  key: Secret,
  transport: Transport,
  options: FetchVendorModelsOptions = {},
): Promise<VendorModelList> {
  const answerMs = options.answerMs ?? ANSWER_MS;
  const nowMs = options.nowMs ?? Date.now();
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const { headers, listKey } = LISTS[provider];
  const { host } = new URL(pageUrl(provider, null));
  const seenCursors = new Set<string>();
  const collected = new Map<string, VendorModel>();
  let cursor: string | null = null;

  try {
    for (let page = 0; page < maxPages; page += 1) {
      const response = await transport(pageUrl(provider, cursor), {
        method: 'GET',
        headers: headers(key.reveal()),
        redirect: 'error',
        signal: AbortSignal.timeout(answerMs),
      });
      const { status } = response;
      // Never read non-200 bodies: an error message could repeat the key.
      if (status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return {
          state: REFUSALS.includes(status) ? 'refused' : 'unconfirmed',
          host,
          status,
          models: null,
        };
      }
      const list = await response.json().catch(() => null);
      if (typeof list !== 'object' || list === null || Array.isArray(list))
        return { state: 'unconfirmed', host, status, models: null };
      const entries = field(list, listKey);
      if (!Array.isArray(entries)) return { state: 'unconfirmed', host, status, models: null };

      let lastIdInPage: string | null = null;
      for (const entry of entries) {
        const parsed =
          provider === 'anthropic'
            ? anthropicEntry(entry)
            : provider === 'google'
              ? googleEntry(entry)
              : openAiEntry(entry, nowMs);
        if (parsed === 'invalid') return { state: 'unconfirmed', host, status, models: null };
        const rawId = field(entry, LISTS[provider].entryKey);
        if (typeof rawId === 'string' && rawId.trim() !== '') lastIdInPage = rawId.trim();
        if (parsed !== null && !collected.has(parsed.name)) collected.set(parsed.name, parsed);
      }

      let nextCursor: string | null = null;
      if (provider === 'google') {
        const token = field(list, 'nextPageToken');
        if (token !== undefined && typeof token !== 'string')
          return { state: 'unconfirmed', host, status, models: null };
        nextCursor = typeof token === 'string' && token !== '' ? token : null;
      } else {
        const hasMore = field(list, 'has_more');
        if (
          provider === 'anthropic'
            ? typeof hasMore !== 'boolean'
            : hasMore !== undefined && typeof hasMore !== 'boolean'
        )
          return { state: 'unconfirmed', host, status, models: null };
        if (hasMore === true) {
          const explicit = field(list, 'last_id');
          const candidate =
            typeof explicit === 'string' && explicit.trim() !== ''
              ? explicit.trim()
              : provider === 'openai'
                ? lastIdInPage
                : null;
          if (!candidate) return { state: 'unconfirmed', host, status, models: null };
          nextCursor = candidate;
        }
      }

      if (nextCursor === null) {
        const models = [...collected.values()].sort((a, b) => a.name.localeCompare(b.name));
        return { state: 'connected', host, status: 200, models };
      }
      if (seenCursors.has(nextCursor)) return { state: 'unconfirmed', host, status, models: null };
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    // Exceeded page cap: never return a partial list as complete.
    return { state: 'unconfirmed', host, status: 200, models: null };
  } catch {
    return { state: 'unconfirmed', host, status: null, models: null };
  }
}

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
