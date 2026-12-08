// Rejected: the loader of the module of Node, taken out of it, loads the parsers.
const { require } = module;
const findings = require('./barrel.js');
export { findings };
