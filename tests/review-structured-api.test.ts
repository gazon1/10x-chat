import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as structured from '../src/pipeline/parsing/structured.js';

/**
 * The boundary between the structured side of a review and the tolerant one.
 *
 * A stage of the pipeline reads an answer the backend validated against the
 * schema of its request. The tolerant parsers read an answer a person wrote,
 * and normalising one is exactly what a structured stage must never do: the
 * answer of a schema-driven request is a value that either matches the
 * contract or fails it. The rule used to be a comment in `findings.ts`; these
 * tests hold it, so that a stage cannot drift back by an import that looks
 * like every other one.
 */

const PIPELINE = path.join(import.meta.dirname, '..', 'src', 'pipeline');

/** Every module of the pipeline, with its source. */
function pipelineSources(): Array<{ file: string; source: string }> {
  const sources: Array<{ file: string; source: string }> = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      sources.push({ file: path.relative(PIPELINE, file), source: readFileSync(file, 'utf8') });
    }
  };
  walk(PIPELINE);
  return sources;
}

describe('the structured side of the review', () => {
  it('exports the structured readers and no tolerant one', () => {
    // What the pipeline may call, and what it may not: the module is the
    // list, and a name that is not here is not reachable through it.
    const exported = Object.keys(structured).sort();
    for (const name of [
      'parseStructuredFindings',
      'parseStructuredDecisions',
      'parseStructuredVerdicts',
      'parseStructuredAssessment',
    ]) {
      expect(exported, name).toContain(name);
    }
    // No entry point of the tolerant side is re-exported: a caller of this
    // module cannot reach one by a name it happens to know. The plan and the
    // identity of a finding are exported as well — they read no answer — and
    // they are the only names that are not a structured reader.
    const notReaders = exported.filter((name) => !name.startsWith('parseStructured'));
    expect(notReaders.sort()).toEqual([
      'decisionId',
      'findingId',
      'groundRequirements',
      'normalizeDecision',
      'normalizeTitle',
      'orderPlan',
      'reconcilePlan',
    ]);
  });

  it('keeps the pipeline off the text parsers', () => {
    // The pipeline reads a validated value: a `parse*(text, role)` call in a
    // module of the pipeline is an answer that was scraped, and it is exactly
    // the mistake this boundary exists to prevent. Both the call and the
    // import are checked: an alias would hide the call from a bare name, and
    // the import is what makes the call possible at all.
    const scrapingCall =
      /\bparse(ReviewerFindings|ReviewerDecisions|Verdicts|ImprovementRecommendations)\s*\(/;
    const textParsers =
      /\b(parseReviewerFindings|parseReviewerDecisions|parseVerdicts|parseImprovementRecommendations)\b/;
    for (const { file, source } of pipelineSources()) {
      // `findings.ts` is where the text parsers are defined and where the
      // other suites call them; the rule is about the stages.
      if (file === 'findings.ts') continue;
      const lines = source.split('\n');
      lines.forEach((line, index) => {
        // A comment may name the parser it explains.
        if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) return;
        const at = `${file}:${index + 1}: ${line.trim()}`;
        expect(scrapingCall.test(line), at).toBe(false);
        // A text parser may be named only where nothing calls it: an import
        // that is not used is dead code, and a lint rule already says so. The
        // name appearing in a string is not an import and not a call.
        const importing = /^\s*import\b/.test(line) || /\bfrom\s+['"]/.test(line);
        if (importing) expect(textParsers.test(line), at).toBe(false);
      });
    }
  });

  it('imports the structured module by name, and only from it', () => {
    // The one import of the review pipeline that reaches a parser: a second
    // path to the same function would be a second rule to keep.
    const review = pipelineSources().find((entry) => entry.file === 'review.ts');
    expect(review, 'the pipeline of a review').toBeDefined();
    expect(review?.source).toContain("from './parsing/structured.js'");
    // The structured entry points are the ones it calls.
    for (const name of ['parseStructuredFindings', 'parseStructuredVerdicts']) {
      expect(review?.source, name).toContain(`${name}(`);
    }
  });
});
