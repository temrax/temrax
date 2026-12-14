// Parsing a launcher starts a Node process. Reuse the answer for identical source
// across the simulated jobs in one test file.
import { readModule } from '../../queue-gate/v5/module.ts';

const parsed = new Map<string, ReturnType<typeof readModule>>();
export function readOnce(text: string) {
  const seen = parsed.get(text);
  if (seen) return seen;
  const answer = readModule(text);
  parsed.set(text, answer);
  return answer;
}
