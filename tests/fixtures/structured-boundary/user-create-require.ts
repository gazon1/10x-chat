// Allowed: the factory of a loader of the project is not the factory of Node.
import { createRequire } from './user-loader.js';

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
