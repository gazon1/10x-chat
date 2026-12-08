// Rejected: the module of the parsers is imported as a whole.
import findings = require('../../../src/pipeline/findings.js');

export const verdicts = findings.parseVerdicts;
