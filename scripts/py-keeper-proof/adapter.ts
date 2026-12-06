// Loads the unchanged Windows adapter with keeper.py as its helper. A resolve hook points three of
// the adapter's own imports to `python-helper.ts`; no other module is affected. The adapter must be
// loaded through this function: a static import would resolve before the hook exists.
import { registerHooks } from 'node:module';

export type Adapter = typeof import('../../packages/supervisor/src/windows/index.ts');

const adapterUrl = new URL('../../packages/supervisor/src/windows/index.ts', import.meta.url).href;
const providerUrl = new URL('./python-helper.ts', import.meta.url).href;
const redirected: ReadonlySet<string> = new Set([
  './compiler.ts',
  '../artifact.ts',
  'node:child_process',
]);
let loaded: Promise<Adapter> | undefined;

export function pythonAdapter(): Promise<Adapter> {
  loaded ??= (() => {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL === adapterUrl && redirected.has(specifier))
          return { url: providerUrl, shortCircuit: true };
        return nextResolve(specifier, context);
      },
    });
    return import('../../packages/supervisor/src/windows/index.ts');
  })();
  return loaded;
}
