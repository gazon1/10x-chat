// Rejected: the module that re-exports a tolerant parser is loaded as a whole.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const parsers = require('./barrel.js');
export { parsers };
