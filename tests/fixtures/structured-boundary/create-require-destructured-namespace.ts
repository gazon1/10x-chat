// Rejected: the factory of the loader of Node is taken out of the namespace of
// the module of Node.
import * as node from 'node:module';

const { createRequire } = node;

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
