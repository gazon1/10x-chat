// Rejected: the tolerant parser is destructured under another name.
const findings = await import('../../../src/pipeline/findings.js');
const { parseVerdicts: scrape } = findings;

export const verdicts = scrape;
