// Allowed: a module of the project that offers no tolerant parser is loaded.
const other = require('./local-module.js');
export { other };
