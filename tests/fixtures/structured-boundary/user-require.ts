// Allowed: a loader of the project, declared in a declaration file.
import { require } from './user-loader.js';

export const findings = require('../../../src/pipeline/findings.js');
