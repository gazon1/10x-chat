/**
 * The identity of a finding and of a decision, read from a text.
 *
 * The id of a finding is a hash of its place and of the normalized title: the
 * same defect keeps it between runs and between reviewers. A decision has the
 * same idea: two roles that report the same decision report one decision.
 *
 * The words carry the meaning and the order carries the rest — a title of
 * stopwords alone has no word to hash, and a decision and its negation are two
 * different contracts.
 */

import { createHash } from 'node:crypto';

/** The words of a text that carry no meaning of their own. */
const STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'is',
  'are',
  'to',
  'of',
  'in',
  'on',
  'and',
  'or',
  'not',
  'no',
  'with',
  'for',
  'this',
  'that',
  'it',
  'be',
  'can',
  'will',
  'does',
  'do',
  'from',
  'by',
  'at',
  'as',
  'if',
  'then',
  'than',
  'but',
  'has',
  'have',
  'when',
  'into',
  'its',
  'their',
]);

/**
 * The negation of a statement — the word that turns it around.
 *
 * A decision and the opposite of a decision are two decisions: "the retry is
 * idempotent" and "the retry is not idempotent" disagree about the contract
 * of the change, and a merge of the two hides the disagreement.
 */
const NEGATIONS = new Set(['not', 'no']);

/** The words of a text. */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** The words of a title that carry its meaning. */
export function tokensOf(title: string): Set<string> {
  return new Set(wordsOf(title).filter((word) => !STOPWORDS.has(word)));
}

/** The comparable form of a title — the words of it, sorted. */
export function normalizeTitle(title: string): string {
  return [...tokensOf(title)].sort().join(' ');
}

/**
 * The id of a finding.
 *
 * The id is a hash of the location and of the normalized title: the same
 * defect keeps it between the runs and between the reviewers.
 *
 * A title of stopwords alone carries no word: it normalizes to nothing, and
 * two such findings of one place would share one id. The raw title keeps them
 * apart.
 *
 * The parts of the key are encoded, not joined: a name of a file may hold a
 * colon, and a key that joins the parts with a colon reads the name of one
 * file as the name of another — two findings of two places would share one
 * id, and the verdict of the verifier of one would settle the other.
 */
export function findingId(finding: { file?: string; line?: number; title: string }): string {
  const title = normalizeTitle(finding.title) || finding.title.trim().toLowerCase();
  const key = JSON.stringify([finding.file ?? '', finding.line ?? '', title]);
  return `f-${createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
}

/**
 * The comparable form of a decision — the words of it, in their order.
 *
 * The order matters: "A sends messages to B" and "B sends messages to A"
 * are two different contracts, and a form that sorts the words of them would
 * read them as one. The negation matters too: a decision and its opposite
 * disagree about the contract of the change.
 */
export function normalizeDecision(decision: string): string {
  return wordsOf(decision)
    .filter((word) => !STOPWORDS.has(word) || NEGATIONS.has(word))
    .join(' ');
}

/**
 * The id of a decision.
 *
 * The id is a hash of the normalized text of the decision: two roles that
 * report the same decision report one decision.
 */
export function decisionId(decision: string): string {
  const key = JSON.stringify(normalizeDecision(decision) || decision.trim().toLowerCase());
  return `d-${createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
}
