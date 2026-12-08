// Rejected: the loader of the module of Node, kept in a name, loads the parsers.
const load = module.require;
const findings = load('./barrel.js');
export { findings };
