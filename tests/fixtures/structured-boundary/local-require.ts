// Allowed: a function of the project that happens to be named `require`.
function require(specifier: string): string {
  return specifier;
}

export const findings = require('../../../src/pipeline/findings.js');
