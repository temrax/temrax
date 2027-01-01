// What setup says where it cannot be sure that one printed command keeps every suite and check.
import assert from 'node:assert/strict';

/** The message prints no ready command and asks for one that runs everything. */
export function asksForOne(message: unknown, label?: string): void {
  const text = String(message);
  assert.doesNotMatch(text, /--test-command \\?["']/u, label);
  assert.match(text, /one command that runs all suites and checks together/iu, label);
}
