// Rejected: the module of the parsers is required as a whole.
const findings = require('../../../src/pipeline/findings.js');

export const verdicts = findings.parseVerdicts;
