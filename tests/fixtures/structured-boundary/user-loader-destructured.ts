// Allowed: a require of the project, taken out of an object of the project, is not the loader of Node.
import { loader } from './user-loader.js';

const { require } = loader;
const findings = require('../../../src/pipeline/findings.js');
export { findings };
