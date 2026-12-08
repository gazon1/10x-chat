// Rejected: the factory of the loader of Node is stored in a local name.
import { createRequire } from 'node:module';

const makeRequire = createRequire;
const require = makeRequire(import.meta.url);
const findings = require('./barrel.js');
export { findings };
