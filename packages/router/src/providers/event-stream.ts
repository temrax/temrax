// Server-sent events whose data is JSON, as the provider APIs stream them.

export function isEventStream(response: Response): boolean {
  const type = response.headers.get('content-type') ?? '';
  return /^text\/event-stream\s*(?:;|$)/iu.test(type);
}

// The data of each event in order. An event ends with an empty line, so one the connection cut off is
// not read. An event without readable data is passed over, as a comment that keeps the line open.
export async function* eventData(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let rest = '';
  for await (const chunk of body) {
    rest += decoder.decode(chunk, { stream: true });
    const events = rest.split(/\r?\n\r?\n/u);
    rest = events.pop()!;
    for (const event of events) {
      const data = event
        .split(/\r?\n/u)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length))
        .join('\n');
      let value: unknown;
      try {
        value = JSON.parse(data);
      } catch {
        continue;
      }
      yield value;
    }
  }
}
