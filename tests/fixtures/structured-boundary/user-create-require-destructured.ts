// Allowed: the factory of the project, taken out of the module of the project, is
// not the factory of Node.
import * as loader from './user-loader.js';

const { createRequire } = loader;

const require = createRequire(import.meta.url);
const findings = require('../../../src/pipeline/findings.js');
export { findings };
