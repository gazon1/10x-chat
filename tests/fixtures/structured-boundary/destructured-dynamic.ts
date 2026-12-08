// Rejected: the tolerant parser is destructured out of a dynamic import.
const { parseVerdicts } = await import('../../../src/pipeline/findings.js');

export const verdicts = parseVerdicts;
