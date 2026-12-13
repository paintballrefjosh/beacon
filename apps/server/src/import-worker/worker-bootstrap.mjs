// Source-mode entry of the import worker (plain JavaScript on purpose). It works like the engine's
// `worker-bootstrap.mjs`.
//
// Worker threads do not go through Vitest's/Vite's transform, and Node's built-in TypeScript
// type stripping does not map the NodeNext-style `./x.js` imports used in our `.ts` files
// back to `./x.ts`. This bootstrap installs a tiny synchronous resolve hook that retries a
// relative `.js` specifier as `.ts`, then loads the real worker. It is only used when the
// host itself runs from `.ts` sources (vitest, tsx, `node --conditions=@beacon/source`);
// built output uses `worker.js` directly and never touches this file.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (/^\.{1,2}\//.test(specifier) && specifier.endsWith('.js')) {
        return nextResolve(specifier.slice(0, -3) + '.ts', context);
      }
      throw error;
    }
  },
});

await import('./worker.ts');
