/**
 * A list read from a caller: a real array without holes whose every position holds an item that
 * passes the check. `Array.prototype.every` and `for … of` skip or invent holes, so every list the
 * analysis and the Git readers take goes through this one reader.
 */
export function readList<T>(
  value: unknown,
  check: (item: unknown) => item is T,
  what: string,
): readonly T[] {
  if (!Array.isArray(value)) throw new TypeError(`${what} must be a list`);
  for (let index = 0; index < value.length; index++)
    if (!Object.hasOwn(value, index) || !check(value[index]))
      throw new TypeError(`${what} holds an item of another shape`);
  return value as T[];
}

export const isText = (item: unknown): item is string => typeof item === 'string';
