// Rejected: the loader of the module of Node, taken out of it, loads the parsers.
const load = module['require'];
const findings = load('./barrel.js');
export { findings };
