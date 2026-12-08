// Rejected: the module of the parsers is imported as a whole.
import * as findings from '../../../src/pipeline/findings.js';

export const verdicts = findings.parseVerdicts;
