export type GoogleTier = 'standard' | 'flex' | 'priority' | 'unknown';
export type GoogleCharge = 'all' | 'input' | 'free' | 'unknown';

export interface GoogleTokens {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly input_tokens_details: { readonly cached_tokens: number };
}

export interface GoogleUsage {
  readonly measured: GoogleTokens | null;
  readonly billable: GoogleTokens | null;
  readonly tier: GoogleTier;
  readonly invalid: boolean;
}

type Fields = Record<string, unknown>;
const object = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

const parts = [
  'promptTokenCount',
  'toolUsePromptTokenCount',
  'candidatesTokenCount',
  'thoughtsTokenCount',
] as const;
const counters = new Set<string>([...parts, 'cachedContentTokenCount', 'totalTokenCount']);
const details = new Set([
  'promptTokensDetails',
  'cacheTokensDetails',
  'candidatesTokensDetails',
  'toolUsePromptTokensDetails',
]);

// Extra labels are harmless. Unknown quantities cannot be assigned a price, even inside lists.
function labelsOnly(value: unknown): boolean {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item === 'boolean') continue;
    if (typeof item === 'string' && !/^\d+$/u.test(item)) continue;
    if (typeof item !== 'object' || seen.has(item)) return false;
    seen.add(item);
    for (const child of Object.values(item)) pending.push(child);
  }
  return true;
}

function validDetail(value: unknown): boolean {
  if (
    !object(value) ||
    typeof value.modality !== 'string' ||
    !value.modality.trim() ||
    !count(value.tokenCount)
  )
    return false;
  return Object.entries(value).every(
    ([name, item]) => name === 'tokenCount' || name === 'modality' || labelsOnly(item),
  );
}

function validMember([name, value]: [string, unknown]): boolean {
  if (counters.has(name)) return count(value);
  if (details.has(name)) return Array.isArray(value) && value.every(validDetail);
  if (name === 'serviceTier') return typeof value === 'string';
  return labelsOnly(value);
}

function tierOf(value: unknown): GoogleTier {
  if (value === undefined || value === 'unspecified' || value === 'standard') return 'standard';
  return value === 'priority' || value === 'flex' ? value : 'unknown';
}

const tokens = (input: number, cached: number, output: number): GoogleTokens => ({
  input_tokens: input,
  output_tokens: output,
  input_tokens_details: { cached_tokens: cached },
});

// A remainder has the rate of its missing part. Multiple missing parts can only
// be recovered when their sum is zero. Cached tokens are already in the prompt.
function readCounts(fields: Fields, inputOnly: boolean): GoogleTokens | 'invalid' | null {
  const values = parts.map((name) => fields[name] as number | undefined);
  const total = fields.totalTokenCount as number | undefined;
  const cached = fields.cachedContentTokenCount as number | undefined;
  const known = values.reduce<number>((sum, n) => sum + (n ?? 0), 0);
  if (!count(known)) return 'invalid';
  const absent = values.filter((n) => n === undefined).length;
  if (total !== undefined) {
    const rest = total - known;
    if (rest < 0 || (absent === 0 && rest !== 0)) return 'invalid';
    if (absent === 1 || rest === 0)
      for (const [i, value] of values.entries()) if (value === undefined) values[i] = rest;
  }
  const [prompt, tools, candidates, thoughts] = values;
  if (prompt === undefined) return null;
  if (cached !== undefined && cached > prompt) return 'invalid';
  // Google omits a zero cache count. Charge all input at the uncached bound
  // unless a modality reports hits without a usable aggregate.
  const hits = fields.cacheTokensDetails as { tokenCount: number }[] | undefined;
  if (cached === undefined && hits?.some((item) => item.tokenCount > 0)) return null;
  if (tools === undefined || candidates === undefined || thoughts === undefined) {
    if (!inputOnly) return null;
    // A safety stop only bills input. Keep any independently reported output.
    return tokens(prompt + (tools ?? 0), cached ?? 0, (candidates ?? 0) + (thoughts ?? 0));
  }
  return tokens(prompt + tools, cached ?? 0, candidates + thoughts);
}

export function readGoogleUsage(value: unknown, charge: GoogleCharge): GoogleUsage {
  const tier = tierOf(object(value) ? value.serviceTier : undefined);
  const counts =
    value === undefined
      ? null
      : object(value) && Object.entries(value).every(validMember)
        ? readCounts(value, charge === 'input')
        : 'invalid';
  const measured = counts === 'invalid' ? null : counts;
  let billable = measured;
  if (charge === 'free') billable = tokens(0, 0, 0);
  else if (charge === 'unknown') billable = null;
  else if (charge === 'input' && measured) billable = { ...measured, output_tokens: 0 };
  return { measured, billable, tier, invalid: counts === 'invalid' };
}
