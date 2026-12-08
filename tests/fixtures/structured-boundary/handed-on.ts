// Rejected: the tolerant parser is handed on to the callers of this module.
const findings = await import('../../../src/pipeline/findings.js');
const parser = findings.parseVerdicts;

export { parser };
