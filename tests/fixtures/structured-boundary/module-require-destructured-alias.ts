// Rejected: the loader of the module of Node, taken out of it under a name, loads the parsers.
const { require: load } = module;
const findings = load('./barrel.js');
export { findings };
