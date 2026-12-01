const inspect = Symbol.for('nodejs.util.inspect.custom');
const REDACTED = '[REDACTED]';

// A key value. It is revealed only where a transport needs it; serialization, string conversion
// and inspection show a placeholder, so a value cannot leak into a result, log or error by accident.
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (typeof value !== 'string' || value.trim() === '') throw new TypeError('empty secret');
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return REDACTED;
  }

  toString(): string {
    return REDACTED;
  }

  [inspect](): string {
    return `Secret(${REDACTED})`;
  }
}

export interface Redactor {
  redact(text: string): string;
}

// Replaces every occurrence of each secret value. Longer values go first, so a value that contains
// another is never left half replaced.
export function redactor(secrets: readonly Secret[]): Redactor {
  const values = [...new Set(secrets.map((secret) => secret.reveal()))].sort(
    (a, b) => b.length - a.length,
  );
  return {
    redact: (text) => values.reduce((safe, value) => safe.split(value).join(REDACTED), text),
  };
}
