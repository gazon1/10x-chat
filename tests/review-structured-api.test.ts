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

  /** The names of the parsers that read a hand-written answer. */
  const TEXT_PARSERS = [
    'parseReviewerFindings',
    'parseReviewerDecisions',
    'parseVerdicts',
    'parseImprovementRecommendations',
  ] as const;

  /**
   * The names a module binds from its imports — whatever the shape of it.
   *
   * The statement is read whole, not line by line: an import may be spread over
   * several lines, and the name may be bound to an alias — `parseVerdicts as
   * scrape` — which a search for the declared name alone would miss at the call
   * site. Every name a `{ ... }` clause binds is collected, with its alias.
   */
  function importedNames(source: string): string[] {
    const names: string[] = [];
    // `import ... from '...'` and the side-effect import, with the clause
    // spanning as many lines as the author wanted.
    const statement = /\bimport\b([\s\S]*?)\bfrom\s*['"][^'"]*['"]/g;
    for (const match of source.matchAll(statement)) {
      const clause = match[1] ?? '';
      const braces = /\{([\s\S]*?)\}/.exec(clause);
      if (braces) {
        for (const entry of (braces[1] ?? '').split(',')) {
          const [imported, alias] = entry.split(/\s+as\s+/);
          const bound = (alias ?? imported ?? '').replace(/\btype\b/, '').trim();
          if (bound !== '') names.push(bound);
        }
      }
      // A default binding and a namespace binding are names too.
      const head = clause
        .replace(/\{[\s\S]*?\}/, '')
        .replace(/,/g, ' ')
        .trim();
      for (const word of head.split(/\s+/)) {
        if (/^[A-Za-z_$][\w$]*$/.test(word) && word !== 'type') names.push(word);
      }
    }
    return names;
  }

  it('keeps the pipeline off the text parsers', () => {
    // The pipeline reads a validated value: a call of a text parser in a
    // module of the pipeline is an answer that was scraped, and it is exactly
    // the mistake this boundary exists to prevent.
    //
    // Two ways in, and both are closed: the name of a text parser, and an alias
    // that stands for one. A module that binds `parseVerdicts as scrape` and
    // calls `scrape()` is caught by the second.
    for (const { file, source } of pipelineSources()) {
      // `findings.ts` is where the text parsers are defined and where the
      // other suites call them; the rule is about the stages.
      if (file === 'findings.ts') continue;
      // The code without its comments: a comment may name the parser it
      // explains, and the check is about what runs.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .split('\n')
        .map((line) => (line.trimStart().startsWith('//') ? '' : line))
        .join('\n');
      // The names this module binds that are a text parser, by declaration or
      // by alias.
      const aliases = importedNames(code).filter((name) =>
        TEXT_PARSERS.includes(name as (typeof TEXT_PARSERS)[number]),
      );
      // And the aliases that stand for one.
      const statement = /\bimport\b([\s\S]*?)\bfrom\s*['"][^'"]*['"]/g;
      for (const match of code.matchAll(statement)) {
        const clause = match[1] ?? '';
        const braces = /\{([\s\S]*?)\}/.exec(clause);
        if (!braces) continue;
        for (const entry of (braces[1] ?? '').split(',')) {
          const [imported, alias] = entry.split(/\s+as\s+/);
          if (!TEXT_PARSERS.includes((imported ?? '').trim() as never)) continue;
          if (alias !== undefined) aliases.push(alias.trim());
        }
      }
      for (const name of aliases) {
        const called = new RegExp(`\\b${name}\\s*\\(`);
        expect(called.test(code), `${file}: calls the text parser \`${name}\``).toBe(false);
      }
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
