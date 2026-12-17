import { registerHooks } from 'node:module';

// Server code imports siblings as .js (what Vercel resolves); point Node at the .ts source.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (e) {
      if (/^\.\.?\/.*\.js$/.test(specifier)) return next(specifier.replace(/\.js$/, '.ts'), context);
      throw e;
    }
  },
});
