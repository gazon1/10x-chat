// Rejected: the module of Node, stored in a local name, loads a module of the parsers.
const currentModule = module;
const findings = currentModule.require('./barrel.js');
export { findings };
