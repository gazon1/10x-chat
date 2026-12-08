// Rejected: the namespace of the parsers, imported at run time, is handed on.
const findings = await import('../../../src/pipeline/findings.js');

export { findings };
