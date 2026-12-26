// A long collection says now and then that it goes on, so that nobody takes it for hanging.
import type { Host } from './host.ts';

const WAIT_MS = 10_000;

/** Says the line when nothing was said for ten seconds. The work itself asks, since it never waits. */
export type SignOfLife = (line: () => string) => void;

export function signOfLife(host: Pick<Host, 'now' | 'output'>): SignOfLife {
  const clock = () => (host.now?.() ?? new Date()).getTime();
  let last = clock();
  return (line) => {
    const now = clock();
    if (now - last < WAIT_MS) return;
    last = now;
    host.output('stderr', Buffer.from(`${line()}\n`));
  };
}

/** `12,000` */
export const counted = (count: number) => count.toLocaleString('en-US');
