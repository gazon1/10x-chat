// Allowed: a bind of the loader of the project is not the loader of Node.
import { loader } from './user-loader.js';

const load = loader.require.bind(loader);
const findings = load('../../../src/pipeline/findings.js');
export { findings };
