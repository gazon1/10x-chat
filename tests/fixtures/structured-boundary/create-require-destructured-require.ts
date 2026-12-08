// Rejected: the factory of the loader of Node is taken out of the module of Node
// with the loader of Node.
const { createRequire } = require('node:module');

const load = createRequire(import.meta.url);
const findings = load('../../../src/pipeline/findings.js');
export { findings };
