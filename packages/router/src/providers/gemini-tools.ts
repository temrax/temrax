import type { ReadFunctions } from './openai-responses-api.ts';
import { field, text } from './process.ts';

type Call = { readonly id: string; readonly name: string; readonly args: object };
type Answer = {
  readonly functionResponse: {
    readonly id: string;
    readonly name: string;
    readonly response: { readonly output: string };
  };
};
type Step =
  | { readonly answer: string }
  | { readonly results: readonly Answer[] }
  | { readonly error: 'invalid_response' | 'limit_exceeded' };

const invalid = { error: 'invalid_response' } as const;
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function declarations(read: ReadFunctions) {
  return read.definitions.map((d) => ({
    name: d.name,
    description: field(d, 'description'),
    parametersJsonSchema: field(d, 'parameters'),
  }));
}

// A response must match the exact call at that position. Never send a result
// for an unknown id, or interleave responses and parallel calls.
export function matched(
  calls: readonly Pick<Call, 'id' | 'name'>[],
  answers: readonly Answer[],
): boolean {
  return (
    calls.length === answers.length &&
    calls.every(
      ({ id, name }, i) =>
        answers[i]?.functionResponse.id === id && answers[i]?.functionResponse.name === name,
    )
  );
}

// Accept only text and read calls. Replay the original model parts, including
// signatures, in memory. Thought text cannot provide the review verdict.
export function readStep(
  parts: unknown,
  read: ReadFunctions,
  seen: Set<string>,
  limit: number,
  expired: () => boolean,
): Step {
  if (!Array.isArray(parts) || !parts.length) return invalid;
  const calls: Call[] = [];
  const output: string[] = [];
  for (const part of parts) {
    if (
      !object(part) ||
      Object.keys(part).some(
        (k) => !['functionCall', 'text', 'thought', 'thoughtSignature'].includes(k),
      )
    )
      return invalid;
    if (part.thought !== undefined && typeof part.thought !== 'boolean') return invalid;
    if (part.thoughtSignature !== undefined && !text(part.thoughtSignature)?.trim()) return invalid;
    if (typeof part.text === 'string' && part.functionCall === undefined) {
      if (!part.thought) output.push(part.text);
      continue;
    }
    if (part.text !== undefined || !object(part.functionCall)) return invalid;
    const { id, name, args } = part.functionCall;
    if (
      typeof id !== 'string' ||
      !id.trim() ||
      seen.has(id) ||
      typeof name !== 'string' ||
      !read.definitions.some((d) => d.name === name) ||
      !object(args)
    )
      return invalid;
    if (!calls.length && !part.thoughtSignature) return invalid;
    if (seen.size >= limit) return { error: 'limit_exceeded' };
    seen.add(id);
    calls.push({ id, name, args });
  }
  if (!calls.length) return output.join('').trim() ? { answer: output.join('') } : invalid;
  const results: Answer[] = [];
  for (const { id, name, args } of calls) {
    if (expired()) return { error: 'limit_exceeded' };
    try {
      const output = read.call(name, JSON.stringify(args));
      results.push({ functionResponse: { id, name, response: { output } } });
    } catch {
      return invalid;
    }
  }
  return matched(calls, results) ? { results } : invalid;
}
