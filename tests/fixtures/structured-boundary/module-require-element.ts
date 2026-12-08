// Rejected: the module of Node loads the module of the parsers through a computed property.
const findings = module['require']('./barrel.js');
export { findings };
