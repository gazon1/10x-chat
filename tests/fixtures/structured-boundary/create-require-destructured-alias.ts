// Rejected: the factory of the loader of Node is taken out of the module of Node
// and stored in a local name.
const { createRequire } = await import('node:module');

const makeRequire = createRequire;
const require = makeRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
