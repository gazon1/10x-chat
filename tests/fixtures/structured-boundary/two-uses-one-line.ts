// Rejected: two uses of the parser on one line are two uses.
import { parseVerdicts } from '../../../src/pipeline/findings.js';

export const both = [parseVerdicts, parseVerdicts];
