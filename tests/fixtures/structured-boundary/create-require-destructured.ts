// Rejected: the factory of the loader of Node is taken out of the module of Node.
const { createRequire } = await import('node:module');

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
