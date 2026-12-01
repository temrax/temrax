// JSON.parse supplies each original primitive token to its reviver on supported Node versions.
// Keep the decimal point separate from the digits so even extreme exponents need no expansion.
export class JsonDecimal {
  readonly #negative: boolean;
  readonly #digits: string;
  readonly #point: number;

  constructor(source: string) {
    const [, sign, whole, fraction = '', exponent = '0'] =
      /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source)!;
    const coefficient = whole + fraction;
    this.#digits = coefficient.replace(/^0+/, '');
    this.#negative = sign === '-' && this.#digits.length > 0;
    const leadingZeros = coefficient.length - this.#digits.length;
    this.#point = whole!.length - leadingZeros + Number(exponent);
  }

  isInteger(): boolean {
    if (!this.#digits || this.#point >= this.#digits.length) return true;
    return this.#point > 0 && !/[1-9]/.test(this.#digits.slice(this.#point));
  }

  // Every numeric literal and bound in the trusted result schema is a nonnegative safe integer.
  compareTo(limit: number): number {
    if (this.#negative) return -1;
    if (!this.#digits) return -Math.sign(limit);
    if (limit === 0) return 1;
    const bound = String(limit);
    if (this.#point !== bound.length) return Math.sign(this.#point - bound.length);
    const whole = this.#digits.slice(0, this.#point).padEnd(this.#point, '0');
    if (whole !== bound) return whole < bound ? -1 : 1;
    return this.isInteger() ? 0 : 1;
  }
}

export function preserveDecimal(
  _key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (typeof value !== 'number') return value;
  if (!context?.source) throw new Error('The runtime must provide JSON number sources');
  return new JsonDecimal(context.source);
}
