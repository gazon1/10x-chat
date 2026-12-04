/**
 * Report every module the CLI loads, as the load happens.
 *
 * The point of the deferred commands is that a run which never touches one
 * never pays for it — the review pipeline pulls in a YAML parser, a schema
 * library and the JSON Schema of every stage. A test of the lookup proves the
 * name is found; it proves nothing about what the process actually imported.
 * This hook resolves from a real process and writes the path of every module
 * the entry point loads, so the test can assert on what was read.
 */
import { registerHooks } from 'node:module';
import path from 'node:path';

const file = process.env.CLI_LOAD_LOG;
if (file) {
  const { appendFileSync } = await import('node:fs');
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      // The file of the module is what was loaded: a bare specifier
      // ('zod') and a URL of the checkout both end up here.
      if (result.url.startsWith('file:')) appendFileSync(file, `${result.url}\n`);
      return result;
    },
  });
}
