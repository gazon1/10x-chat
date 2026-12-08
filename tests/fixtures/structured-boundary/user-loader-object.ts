// Allowed: an object of the project that holds a loader is not the module of Node.
import { loader } from './user-loader.js';

const findings = loader.require('../../../src/pipeline/findings.js');
export { findings };
