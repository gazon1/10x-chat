// Rejected: the parser is called through the method of a function.
import { parseVerdicts } from '../../../src/pipeline/findings.js';

export const called = parseVerdicts.call(null, 'answer');
export const applied = parseVerdicts.apply(null, ['answer']);
export const bound = parseVerdicts.bind(null);
