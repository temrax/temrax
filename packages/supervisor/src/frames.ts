const LIMIT = 64 * 1024 * 1024;
export function frame(value: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > LIMIT) throw new Error('protocol-limit');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}
export class Frames {
  #pending = Buffer.alloc(0);
  push(bytes: Buffer): unknown[] {
    this.#pending = Buffer.concat([this.#pending, bytes]);
    const values: unknown[] = [];
    while (this.#pending.length >= 4) {
      const size = this.#pending.readUInt32BE(0);
      if (!size || size > LIMIT) throw new Error('protocol-frame');
      if (this.#pending.length < size + 4) break;
      values.push(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(this.#pending.subarray(4, size + 4)),
        ),
      );
      this.#pending = this.#pending.subarray(size + 4);
    }
    return values;
  }
  end(): void {
    if (this.#pending.length) throw new Error('protocol-truncated');
  }
}
