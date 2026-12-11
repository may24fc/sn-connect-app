// Next.js resolves `server-only` itself; a plain Node/tsx process can't. This maps it to an empty
// module (for both `import` and the `require` tsx compiles to) so CLI scripts can import
// server-side library code such as the BSB indexer. Needs Node 22.15+ (`registerHooks`).
import { registerHooks } from 'node:module';

const EMPTY = new URL('./server-only-empty.cjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'server-only') return { url: EMPTY, shortCircuit: true };
    return next(specifier, context);
  },
});
