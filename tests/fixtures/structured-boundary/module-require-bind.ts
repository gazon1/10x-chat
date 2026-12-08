// Rejected: the loader of the module of Node, bound to the module, loads the parsers.
const load = module.require.bind(module);
const findings = load('./barrel.js');
export { findings };
