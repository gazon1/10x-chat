// Rejected: the tolerant parser is read as a property, by name.
const findings = await import('../../../src/pipeline/findings.js');

export const verdicts = findings['parseVerdicts'];
