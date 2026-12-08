// Rejected: the loader of Node is built by Node itself.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
