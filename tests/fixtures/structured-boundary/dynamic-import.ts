// Rejected: the module of the parsers is imported at run time.
const findings = await import('../../../src/pipeline/findings.js');

export const verdicts = findings.parseVerdicts;
