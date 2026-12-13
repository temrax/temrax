import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// Each load has a unique URL. Only the in-memory TypeScript source of that module changes.
export async function variant(file: string, label: string, edits: readonly [string, string][]) {
  const url = new URL('../../' + file + '.ts?' + label, import.meta.url);
  let source = readFileSync(url, 'utf8');
  for (const [from, to] of edits) {
    assert.equal(source.split(from).length, 2, from);
    source = source.replace(from, () => to);
  }
  const hooks = registerHooks({
    load(specifier, context, next) {
      if (specifier !== url.href) return next(specifier, context);
      return { format: 'module-typescript', shortCircuit: true, source };
    },
  });
  try {
    return await import(url.href);
  } finally {
    hooks.deregister();
  }
}
