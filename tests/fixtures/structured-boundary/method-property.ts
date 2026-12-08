// Rejected: the method of the parser is taken as a value.
import { parseVerdicts } from '../../../src/pipeline/findings.js';

export const invoke = parseVerdicts.call;
export const bound = parseVerdicts.bind;
export const applied = parseVerdicts.apply;
