// Shared by green-tree.test.ts and green-tree-cache.test.ts.
import type { ExecutionInput } from '../../src/index.ts';

export function withoutExecutions(store: ExecutionInput['store']) {
  return {
    ...store,
    get: async (key: string) => {
      const bytes = await store.get(key);
      return bytes && Buffer.from(bytes).includes('"kind":"verify-execution"') ? null : bytes;
    },
  };
}
