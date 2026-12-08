// Rejected: the module of Node, stored in a local name, loads through a computed property.
const currentModule = module;
const findings = currentModule['require']('./barrel.js');
export { findings };
