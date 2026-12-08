// Allowed: a function of the project that is called `createRequire` is not the
// factory of Node.
export function createRequire(url: string): (specifier: string) => string {
  return () => '';
}

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
