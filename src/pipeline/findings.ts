import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AssessmentOutputSchema,
  DECISION_KINDS,
  DecisionSchema,
  decisionKindOf,
  FindingSchema,
  notesOf,
  type PlanItemOutput,
  PlanItemSchema,
  RejectedIdeaSchema,
  SEVERITIES,
  StrictDecisionSchema,
  StrictFindingSchema,
  StrictReviewerShellSchema,
  StrictVerdictSchema,
  StrictVerificationShellSchema,
  VERIFICATIONS,
  VerdictSchema,
} from './contracts.js';
import type {
  Decision,
  Finding,
  FindingSeverity,
  FindingVerification,
  RejectedIdea,
  ReviewImprovement,
  ReviewRole,
} from './types.js';

/**
 * The parsers of the answers of the reviewers.
 *
 * Every answer has two parsers: one that reads a **structured value** — the
 * validated envelope of a schema-driven request — and one that reads a
 * **free-form text**. The review pipeline uses the first one only: a stage
 * that asks for a schema never scans the text of the answer for JSON (see
 * Issue #125). The text parsers are the public helper of the package: they
 * read an answer that was written by hand or by another tool, and they are
 * covered by their own tests.
 */

export { SEVERITIES, DECISION_KINDS, VERIFICATIONS };

/** The result of parsing the answer of a reviewer. */
export interface ParsedFindings {
  /** The findings that passed the schema. */
  findings: Finding[];
  /** The entries that did not pass it, and why. */
  invalid: string[];
}

/** The verdict of a verification pass for one finding. */
export interface VerificationVerdict {
  /** The id of the finding the verdict belongs to. */
  id: string;
  verdict: FindingVerification;
  evidence: string;
  note?: string;
}

/** The result of parsing the answer of a verification pass. */
export interface ParsedVerdicts {
  verdicts: VerificationVerdict[];
  invalid: string[];
}

/** The result of parsing the decisions of an answer. */
export interface ParsedDecisions {
  /** The decisions that passed the schema. */
  decisions: Decision[];
  /** The entries that did not pass it, and why. */
  invalid: string[];
}

/** The result of parsing the answer of the advisory improvement assessment. */
export interface ParsedImprovements {
  recommendations: ReviewImprovement[];
  invalid: string[];
  /** No payload of recommendations was found — the answer was not read. */
  missing: boolean;
  /** The ideas that were considered and left out of the plan. */
  rejected?: RejectedIdea[];
}

/**
 * How many broken delimiters of an answer are tolerated.
 *
 * The delimiters of a payload that was read are its own — only the ones that
 * carry no JSON at all are counted, and they are the ones of the prose.
 */
const MAX_JSON_CANDIDATES = 50;

/**
 * The JSON payloads of an answer.
 *
 * `exhausted` says that the bound of the candidates was reached: the payload
 * of the answer may lie behind the delimiters that were not tried, and the
 * answer is then not read as "no findings" but as a failure.
 */
export interface JsonCandidates {
  /** The payloads that were found, in the order they appear. */
  candidates: JsonCandidate[];
  /** The bound of the candidates was reached. */
  exhausted: boolean;
}

/**
 * The balanced slice that starts at an opening delimiter.
 *
 * The scan knows the strings: a brace inside a string value does not open a
 * nested object, and an escaped quote does not close a string.
 */
function balancedSlice(text: string, start: number): string | undefined {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (character === open) {
      depth += 1;
    } else if (character === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

/** A JSON payload of an answer, with the place it was found. */
export interface JsonCandidate {
  /** The value of the payload. */
  value: unknown;
  /** The payload sat in a fenced block — a model fences its payload. */
  fenced: boolean;
  /** Where the payload starts in the answer. */
  at: number;
  /** Where the payload ends in the answer. */
  end: number;
  /** The prose introduces the payload as an example of the format. */
  example: boolean;
}

/** A fenced block of an answer. */
interface Fence {
  /** The content of the block — without the delimiters and the info string. */
  text: string;
  /** The offset of the opening fence in the answer. */
  at: number;
  /** The offset of the content of the block in the answer. */
  contentAt: number;
  /** The offset after the closing fence in the answer. */
  end: number;
}

/**
 * The fenced blocks of an answer.
 *
 * A fence of Markdown is three backticks or more, and it is closed by a run
 * of backticks that is at least as long as the opening one — a block of four
 * backticks may hold a fence of three. The info string of the opening fence
 * names the language of the block (`json` in any case) and is not a part of
 * its content. A block that is never closed is not a block: its text stays in
 * the plain text of the answer.
 */
function fencesOf(text: string): Fence[] {
  const fences: Fence[] = [];
  let index = 0;
  while (index < text.length) {
    const open = text.indexOf('```', index);
    if (open < 0) break;
    let opening = 0;
    while (text[open + opening] === '`') opening += 1;
    // The content starts after the info string: the name of the language is
    // not a part of the payload.
    let start = open + opening;
    while (text[start] === ' ' || text[start] === '\t') start += 1;
    const tag = /[A-Za-z][A-Za-z0-9_+.-]*/y;
    tag.lastIndex = start;
    let contentStart = start + (tag.exec(text)?.[0].length ?? 0);
    while (text[contentStart] === ' ' || text[contentStart] === '\t') contentStart += 1;
    const close = closingFence(text, contentStart, opening, lineStart(text, open));
    if (!close) break;
    // A block that holds nothing but its info string is the info string
    // itself — a payload of `true` is a payload, not a language.
    const content = text.slice(contentStart, close.start);
    const empty = content.trim() === '';
    fences.push({
      text: empty ? text.slice(start, close.start) : content,
      at: open,
      // The content of the fence is at its own place in the answer: the
      // payload that is in it is at the place of its content, and the prose
      // around it is the prose of the answer.
      contentAt: empty ? start : contentStart,
      end: close.end,
    });
    index = close.end;
  }
  return fences;
}

/**
 * The run of backticks that closes a fence, if the answer carries one.
 *
 * A fence of Markdown is closed by a run that stands on a line of its own:
 * only whitespace may follow it, and nothing but whitespace may come
 * before it. The fence of a payload that a model wrote in its sentence is
 * the one exception — it is closed on the line of its opening.
 */
function closingFence(
  text: string,
  from: number,
  opening: number,
  openLine: number,
): { start: number; end: number } | undefined {
  let index = from;
  while (index < text.length) {
    const at = text.indexOf('`', index);
    if (at < 0) return undefined;
    let run = 0;
    while (text[at + run] === '`') run += 1;
    if (run >= opening && closesTheLine(text, at, at + run, openLine)) {
      return { start: at, end: at + run };
    }
    index = at + run;
  }
  return undefined;
}

/** Whether a run of backticks stands where the fence of Markdown may end. */
function closesTheLine(text: string, start: number, end: number, openLine: number): boolean {
  const line = lineStart(text, start);
  // Nothing but whitespace after the run on its line.
  const rest = text.slice(end);
  const newline = rest.indexOf('\n');
  const tail = newline < 0 ? rest : rest.slice(0, newline);
  if (tail.trim() !== '') return false;
  // Nothing but whitespace before it — or the fence is closed on the line of
  // its opening, which is the fence of a payload in a sentence.
  if (text.slice(line, start).trim() === '') return true;
  return line === openLine;
}

/** The offset of the start of the line the offset is on. */
function lineStart(text: string, at: number): number {
  return text.lastIndexOf('\n', at - 1) + 1;
}

/**
 * Every JSON payload of an answer, in the order they appear.
 *
 * A model wraps its JSON in a fence, in a sentence, or in both — and a
 * sentence may carry brackets of its own before the payload. Every balanced
 * object and array of the answer is therefore read. A fence is read on its
 * own and is blanked out of the plain text, so that the delimiters of a
 * payload are counted once.
 */
export function jsonCandidates(text: string): JsonCandidates {
  const fences = fencesOf(text);
  const sources: { text: string; fenced: boolean; at: number }[] = fences.map((fence) => ({
    text: fence.text,
    fenced: true,
    at: fence.contentAt,
  }));
  // The plain text of the answer carries the fences as well: they are blanked
  // out, so that the delimiters of a fenced payload are not counted twice.
  // The offsets of a match are the offsets of the code units of the string:
  // the copy is split the same way, or a character outside the Basic
  // Multilingual Plane before a fence blanks the wrong places.
  const plain = text.split('');
  for (const fence of fences) {
    for (let index = fence.at; index < fence.end; index += 1) plain[index] = ' ';
  }
  sources.push({ text: plain.join(''), fenced: false, at: 0 });

  const candidates: JsonCandidate[] = [];
  let exhausted = false;
  for (const source of sources) {
    // The end of the last payload that was read: the delimiters inside it are
    // the ones of the payload, not the ones of the prose.
    let covered = 0;
    let broken = 0;
    for (let index = 0; index < source.text.length; index += 1) {
      const character = source.text[index];
      if (character !== '{' && character !== '[') continue;
      // A payload that is nested in another one is a part of it, not an
      // answer: the answer of a reviewer is the payload of the top level.
      if (index < covered) continue;
      const slice = balancedSlice(source.text, index);
      if (!slice) {
        broken += 1;
        if (broken > MAX_JSON_CANDIDATES) {
          // The payload of the answer may lie behind this delimiter: the
          // answer is not read as "no findings" but as a failure.
          exhausted = true;
          break;
        }
        continue;
      }
      try {
        const value: unknown = JSON.parse(slice);
        covered = Math.max(covered, index + slice.length);
        // Two payloads that carry the same value are two payloads: the answer
        // comes last, and an example that repeats the answer of the reviewer
        // does not erase it.
        const at = source.at + index;
        candidates.push({
          value,
          fenced: source.fenced,
          at,
          end: at + slice.length,
          example: false,
        });
      } catch {
        broken += 1;
        if (broken > MAX_JSON_CANDIDATES) {
          exhausted = true;
          break;
        }
      }
    }
  }
  // The prose that introduces a payload is the prose between it and the
  // payload before it: the word that says "example" belongs to the sentence
  // that introduces the payload, and not to a word of a payload.
  candidates.sort((a, b) => a.at - b.at);
  let prose = 0;
  for (const candidate of candidates) {
    candidate.example = introducesAsExample(text.slice(prose, candidate.at));
    prose = candidate.end;
  }
  return { candidates, exhausted };
}

/** A non-empty string, or undefined. */
function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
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

/**
 * The words of a text.
 *
 * The letters and the numbers of every alphabet: a title written in another
 * script carries its meaning too, and an empty title would give the same id
 * to two different findings.
 */
function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '');
}

/** The words of a title that carry its meaning. */
function tokensOf(title: string): Set<string> {
  return new Set(wordsOf(title).filter((word) => !STOPWORDS.has(word)));
}

/** The comparable form of a title — the words of it, sorted. */
export function normalizeTitle(title: string): string {
  return [...tokensOf(title)].sort().join(' ');
}

/**
 * Whether the prose introduces a payload as an example of the format.
 *
 * A model that shows the format of its answer writes a word before the
 * payload — "for example", "a sample answer", "e.g.". Such a payload carries
 * the entries of the example, not the entries the reviewer found, and it must
 * never pass as the answer: the review would report findings that nobody
 * made, and the audit of the decisions would pass on an answer that never
 * answered.
 *
 * The word must introduce the payload that follows it: the marker and the
 * payload belong to the same sentence, and no full stop, exclamation mark or
 * question mark lies between them. A sentence that talks about an example of
 * the problem, and not of the format of the answer, says nothing about the
 * payload that comes after it — "one example of this problem is the missing
 * validation. Here are my actual findings:" introduces the answer, not an
 * example.
 *
 * A preamble that only names the format — "the format I use is" — introduces
 * no example: the payload that follows it may be the answer itself.
 *
 * The prose is the text between the payload and the one before it: a word of
 * a payload says nothing about the payload that follows it.
 */
function introducesAsExample(prose: string): boolean {
  // The abbreviations carry their own full stops: they are masked before the
  // prose is read, so that they do not end a sentence.
  const masked = prose.replace(/\be\.g\./gi, EXAMPLE_EG).replace(/\bi\.e\./gi, EXAMPLE_IE);
  const markers = [...masked.matchAll(EXAMPLE_PATTERN)];
  const last = markers.at(-1);
  if (!last) return false;
  // The full stop that ends the label of the payload is not a sentence of its
  // own: only the punctuation that lies between the marker and the payload
  // tells that another sentence came in between.
  const between = masked.slice(last.index + last[0].length).replace(/[\s.!?]+$/, '');
  return !/[.!?]/.test(between);
}

/** The words that introduce an example of the format of an answer. */
const EXAMPLE_PATTERN = /\b(example|examples|sample)\b|\bexampleabbreviation\b/gi;

/** The abbreviation that introduces an example. */
const EXAMPLE_EG = 'exampleabbreviation';

/** The abbreviation that carries a full stop but introduces no example. */
const EXAMPLE_IE = 'ieabbreviation';

/**
 * The payload of the answer — the last payload of the text.
 *
 * The answer comes last: a model that repeats the format of its answer puts
 * the format first, and the answer that follows is the one that counts. The
 * payload of the answer is found by its position and not by the shape it has:
 * an answer whose findings are malformed is still the answer, and the parser
 * of the findings is the one that has to report it.
 *
 * A payload that the prose introduces as an example is not the answer, and it
 * never passes as one — not even when it is the only payload of the answer:
 * the answer of a reviewer is the payload of the top level, and the example
 * of the format is not it. An answer that carries nothing but an example is
 * no answer at all, and the step of the reviewer fails.
 *
 * An empty bare list is the second exception: it carries nothing, and a list
 * of the prose — an empty pair of brackets in a sentence — says nothing about
 * the review. It is displaced by every other payload of the answer, and it
 * answers only when nothing else does. A payload under the key is never
 * displaced by it, not even when it carries no findings: the prompt asks for
 * that payload, and it is the answer that says there is none.
 */
function answerCandidate(
  candidates: JsonCandidate[],
  carriesShape: (value: unknown) => boolean = carriesTheShapeOfAnAnswer,
): JsonCandidate | undefined {
  const eligible = candidates.filter((candidate) => carriesShape(candidate.value));
  // An example is not an answer. An answer that carries nothing but an
  // example has not answered, and the step of the reviewer fails: an example
  // that passes as the answer would pass the audit of a reviewer that never
  // ran it.
  const base = eligible.filter((candidate) => !candidate.example);
  const pool = base.every((candidate) => isEmptyBareList(candidate.value))
    ? base
    : base.filter((candidate) => !isEmptyBareList(candidate.value));
  let answer: JsonCandidate | undefined;
  for (const candidate of pool) {
    if (!answer || candidate.at > answer.at) answer = candidate;
  }
  return answer;
}

/** Whether a payload is a bare list that carries nothing. */
function isEmptyBareList(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

/** Whether a payload carries the shape of an answer of a reviewer. */
function carriesTheShapeOfAnAnswer(value: unknown): boolean {
  // A bare list is the answer of a reviewer that answered without the key —
  // but only a list of entries: a list of strings is a list of the prose
  // ("the files I looked at"), and a list of payloads is a container of
  // payloads. Neither carries the answer, and neither may replace it.
  if (Array.isArray(value)) {
    return value.length === 0 || value.every((entry) => isAnEntryOfTheFindings(entry));
  }
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  // The presence of the key marks the payload of the answer, not its value:
  // an answer whose findings are malformed is still the answer, and the
  // parser of the findings is the one that has to report it.
  return 'findings' in record || 'decisions' in record;
}

/**
 * Whether an entry of a bare list is an entry of the findings.
 *
 * The decisions of an answer travel next to the findings: a bare list of them
 * is a list of decisions, and it must not be read as a list of findings.
 */
function isAnEntryOfTheFindings(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const value = entry as Record<string, unknown>;
  return !('findings' in value) && !('needsHuman' in value);
}

/** Whether a payload carries the shape of an answer of a verifier. */
function carriesTheShapeOfAVerdictionAnswer(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0 || value.every((entry) => !!entry && typeof entry === 'object');
  }
  if (!value || typeof value !== 'object') return false;
  // The presence of the key marks the payload of the answer, not its value: a
  // verdicts field that is not a list is a malformed answer, and it must not
  // pass as an answer without verdicts.
  return 'verdicts' in (value as Record<string, unknown>);
}

/**
 * Whether a payload carries the shape of an answer of the decisions.
 *
 * The shape is a list of decisions: a payload that carries the key with a
 * broken list is no answer of the audit — it is a broken payload, and it is
 * reported wherever it is. A reviewer that answered a good list and a broken
 * one are two things, and the good one must not disappear because the broken
 * one came after it.
 */
function carriesTheShapeOfADecisionAnswer(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Array.isArray((value as Record<string, unknown>).decisions);
}

/** The note of a payload that carries the key of the decisions with a broken list. */
function brokenDecisionsOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!('decisions' in record) || Array.isArray(record.decisions)) return undefined;
  return 'decisions: the property is not an array';
}

/**
 * Parse the answer of a reviewer.
 *
 * A reviewer that answers with prose has answered nothing: the payload is
 * missing and the finding is empty. An entry that does not pass the schema
 * is reported as invalid — it is never silently dropped and never silently
 * promoted.
 *
 * An answer may carry more than one payload: an example of the schema in the
 * prose of the answer is one of them. The payload that carries the answer is
 * the one that is read — the example of a finding does not carry it, and a
 * malformed answer fails the step instead of being hidden by an example that
 * happens to pass the schema. The payloads of both shapes are read into one
 * pool: a payload under the key of the format must not hide a bare list that
 * carries the findings.
 */
/**
 * Parse a reviewer answer from a structured value (no text scraping).
 *
 * The answer is what the request asked for: a closed object of the findings
 * and the decisions, and nothing else. A bare list, a missing list or a key
 * the schema does not name is an answer of another shape — the request does
 * not allow it, and the parser does not invent a second contract that does.
 *
 * The entries are still read one by one: the envelope is all-or-nothing, and
 * a finding that does not parse is a finding that is named and left out.
 */
export function parseReviewerFindingsFromValue(value: unknown, role: ReviewRole): ParsedFindings {
  const shell = StrictReviewerShellSchema.safeParse(value);
  if (!shell.success) {
    return { findings: [], invalid: withWrittenKinds(notesOf(shell.error), value) };
  }
  return parseFindingEntries(shell.data.findings, role, StrictFindingSchema);
}

/**
 * The findings of an answer that a person or another tool wrote.
 *
 * The envelope is the one of the answer the text parser found — an object of
 * findings, and a bare list when the writer left the key out — and the entries
 * are normalised: a severity in any case is still a severity. The pipeline
 * never reaches this: a stage that asked for a schema reads the strict one.
 */
function parseHandWrittenFindings(value: unknown, role: ReviewRole): ParsedFindings {
  const shape = handWrittenReviewerAnswer(value);
  if (shape.answer === undefined) return { findings: [], invalid: shape.invalid };
  return parseFindingEntries(shape.answer.findings, role);
}

/**
 * The two lists of an answer that was written by hand.
 *
 * A person writes the answer the prompt asks for — an object of the findings
 * and the decisions — and also a bare list of findings when the key is left
 * out. Neither is the contract of a structured request; both are what the text
 * parsers have always read, and a bare list is still a list of findings.
 */
function handWrittenReviewerAnswer(value: unknown): {
  answer?: { findings: unknown[]; decisions: unknown[] };
  invalid: string[];
} {
  if (Array.isArray(value)) return { answer: { findings: value, decisions: [] }, invalid: [] };
  if (!value || typeof value !== 'object') {
    return { invalid: ['the structured answer is not an object of findings'] };
  }
  const record = value as Record<string, unknown>;
  if (!('findings' in record)) {
    return { invalid: ['the structured answer carries no findings field'] };
  }
  if (!Array.isArray(record.findings)) {
    return {
      invalid: ['the structured answer carries a findings field that is not a list of findings'],
    };
  }
  return {
    answer: {
      findings: record.findings,
      decisions: Array.isArray(record.decisions) ? record.decisions : [],
    },
    invalid: [],
  };
}

export function parseReviewerFindings(text: string, role: ReviewRole): ParsedFindings {
  const { candidates, exhausted } = jsonCandidates(text);
  // The bound of the candidates was reached: the payload of the answer may be
  // behind the delimiters that were not tried. The answer is then no answer,
  // not an answer without findings.
  const notes = exhausted
    ? [
        `the answer carries more than ${MAX_JSON_CANDIDATES} delimiters without JSON — the payload may be missed`,
      ]
    : [];
  // The payload of the answer is the last payload of the answer: the answer
  // comes last, and the number of the entries does not decide. An example of
  // the schema that precedes the answer carries findings that the reviewer did
  // not make, and it must not pass as the answer.
  const answer = answerCandidate(candidates, carriesTheShapeOfAnAnswer);
  if (!answer) {
    return {
      findings: [],
      invalid: [
        `the answer contains no JSON payload of findings${shapeOfTheAnswer(text)}`,
        ...notes,
      ],
    };
  }
  const parsed = parseHandWrittenFindings(answer.value, role);
  return { findings: parsed.findings, invalid: [...parsed.invalid, ...notes] };
}

/**
 * The findings of one payload of an answer.
 *
 * The schema is the one of the caller: a structured answer is read strictly,
 * by the contract of the request, and a hand-written one is normalised, so
 * that a severity in any case is still a severity. The entries are judged one
 * by one either way — a reviewer that lost one finding is a reviewer that did
 * not finish, and the others are still the findings of the change.
 */
function parseFindingEntries(
  entries: unknown[],
  role: ReviewRole,
  schema: typeof FindingSchema | typeof StrictFindingSchema = FindingSchema,
): ParsedFindings {
  const findings: Finding[] = [];
  const invalid: string[] = [];
  entries.forEach((entry, index) => {
    const parsed = schema.safeParse(entry);
    if (!parsed.success) {
      // The line of a finding is a place, not a text: a line the schema
      // refuses is a malformed line, and it is named as one.
      const refused = notesOf(parsed.error);
      const notes = refused.some((note) => note.startsWith('line '))
        ? [...refused.filter((note) => !note.startsWith('line ')), 'line malformed']
        : refused;
      invalid.push(`findings[${index}]: ${notes.join(', ')}`);
      return;
    }
    const value = parsed.data as {
      title: string;
      severity: Finding['severity'];
      category: Finding['category'];
      file?: string;
      line?: number;
      endLine?: number;
      problem: string;
      impact: string;
      evidence: string[];
      fix?: string;
    };
    const file = value.file === '' ? undefined : value.file;
    findings.push({
      id: findingId({
        ...(file ? { file } : {}),
        ...(value.line ? { line: value.line } : {}),
        title: value.title,
      }),
      title: value.title,
      severity: value.severity,
      category: value.category,
      ...(file ? { file } : {}),
      ...(value.line ? { line: value.line } : {}),
      ...(value.endLine ? { endLine: value.endLine } : {}),
      problem: value.problem,
      impact: value.impact,
      evidence: value.evidence,
      ...(value.fix ? { fix: value.fix } : {}),
      // A finding is not confirmed because it parsed: the verification pass
      // is what decides.
      verification: 'unverified',
      reportedBy: [role],
    });
  });

  return { findings, invalid };
}

/**
 * The note of a kind that is not a kind.
 *
 * The note names the word the reviewer wrote: the kind of a decision is the
 * one field of the audit that the model answers in prose, and a report that
 * says only "unknown" does not say what the reviewer wrote. The word is the
 * answer of the reviewer and carries nothing the report does not already
 * carry.
 */
function kindNoteOf(value: unknown): string {
  const text = textOf(value);
  if (!text) return ' (the answer carries no kind)';
  return `: "${text.length > 60 ? `${text.slice(0, 60)}…` : text}"`;
}

/**
 * The shape of an answer that carries no payload.
 *
 * The note says what the answer looks like: how long it is and how it begins.
 * A reviewer that answers in prose is a model that did not follow the format,
 * and the report has to say that — the length and the first words are enough
 * to tell it apart from an answer that was cut off.
 */
function shapeOfTheAnswer(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const head = flat.slice(0, 120);
  return ` (${text.length} characters, the answer starts with "${head}${flat.length > 120 ? '…' : ''}")`;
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

/**
 * Parse the decisions of the answer of a reviewer.
 *
 * The answer must carry the key of the decisions: the list may be empty, but
 * the key must be there — a reviewer that answered without it did not do the
 * audit, and an audit that passes by silence is not an audit. An answer that
 * carries the key with a broken list is malformed too: the answer does not
 * report no decision, it reports a broken one. An entry that does not pass
 * the schema is invalid — it is reported, never silently dropped.
 *
 * Only a payload that carries the key of the decisions is read: a bare list of
 * findings is not a list of decisions. The last such payload is the answer —
 * a model that repeats the format of the answer puts the format first, and
 * the answer that follows is the one that counts.
 */
/**
 * Parse reviewer decisions from a structured value (no text scraping).
 *
 * The same envelope as the findings: the decisions travel in the answer the
 * request asked for, and an answer of another shape is refused before its
 * entries are read.
 */
export function parseReviewerDecisionsFromValue(value: unknown, role: ReviewRole): ParsedDecisions {
  const shell = StrictReviewerShellSchema.safeParse(value);
  if (!shell.success) {
    return { decisions: [], invalid: withWrittenKinds(notesOf(shell.error), value) };
  }
  return parseDecisionEntries(shell.data.decisions, role, StrictDecisionSchema);
}

/**
 * The notes of a refused answer, with the word the model wrote for a kind.
 *
 * The schema refuses a kind outside the four, and Zod reports the options but
 * not the value it saw. The raw answer is still here, and the kind is the one
 * field a model answers in prose: a report that says only "invalid option"
 * hides the answer it judged — "Confirmed behavioral change" is recognisable,
 * "invalid option" is not.
 */
function withWrittenKinds(notes: string[], value: unknown): string[] {
  const decisions =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).decisions
      : undefined;
  if (!Array.isArray(decisions)) return notes;
  return decisions.reduce<string[]>(
    (all, entry, index) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return all;
      const kind = (entry as Record<string, unknown>).kind;
      // The kind that passed the schema is not reported: the strict contract
      // reads one of the four words, and a phrase is not one of them — even
      // when the normaliser of the text parsers would have known it.
      if (typeof kind === 'string' && (DECISION_KINDS as readonly string[]).includes(kind)) {
        return all;
      }
      const note = `decisions[${index}]: kind is not one of ${DECISION_KINDS.join('|')}${kindNoteOf(kind)}`;
      // The note of the envelope already names the field, as `decisions.0.kind`:
      // the word is appended to it, so the reader keeps the position and gets
      // the value that did not belong there.
      const named = all.findIndex(
        (one) => one.includes(`decisions.${index}.kind`) || one.includes(`decisions[${index}]`),
      );
      if (named >= 0) all[named] = `${all[named]} — the answer wrote${kindNoteOf(kind)}`;
      else all.push(note);
      return all;
    },
    [...notes],
  );
}

/** The decisions of an answer that a person or another tool wrote. */
function parseHandWrittenDecisions(value: unknown, role: ReviewRole): ParsedDecisions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { decisions: [], invalid: ['the structured answer is not an object of decisions'] };
  }
  const record = value as Record<string, unknown>;
  if (!('decisions' in record)) {
    return { decisions: [], invalid: ['the structured answer carries no decisions field'] };
  }
  if (!Array.isArray(record.decisions)) {
    return { decisions: [], invalid: ['decisions: the property is not an array'] };
  }
  return parseDecisionEntries(record.decisions, role);
}

export function parseReviewerDecisions(text: string, role: ReviewRole): ParsedDecisions {
  const { candidates } = jsonCandidates(text);
  // A payload that carries the key of the decisions with a broken list is
  // reported wherever it is: a broken payload does not disappear because
  // another payload answers. An example of the format is no broken payload —
  // it is not an answer at all.
  const broken = candidates
    .filter((candidate) => !candidate.example)
    .map((candidate) => brokenDecisionsOf(candidate.value))
    .filter((note): note is string => note !== undefined);
  // The answer of the decisions is chosen like the answer of the findings: the
  // last payload that is not an example of the format. The answer is chosen
  // before it is read: a malformed answer is the answer, and it fails the step
  // instead of falling back to an earlier payload.
  const answer = answerCandidate(candidates, carriesTheShapeOfADecisionAnswer);
  if (!answer) {
    return {
      decisions: [],
      invalid: [
        ...broken,
        `the answer carries no decisions — the key is missing${shapeOfTheAnswer(text)}`,
      ],
    };
  }
  const parsed = parseHandWrittenDecisions(answer.value, role);
  return { decisions: parsed.decisions, invalid: [...parsed.invalid, ...broken] };
}

/**
 * The decisions of one payload of an answer.
 *
 * The schema is the one of the caller, like the findings: the structured
 * answer is read strictly and a hand-written one is normalised.
 */
function parseDecisionEntries(
  entries: unknown[],
  role: ReviewRole,
  schema: typeof DecisionSchema | typeof StrictDecisionSchema = DecisionSchema,
): ParsedDecisions {
  const decisions: Decision[] = [];
  const invalid: string[] = [];
  entries.forEach((entry, index) => {
    const parsed = schema.safeParse(entry);
    if (!parsed.success) {
      // The kind is the one field of the audit the model answers in prose: the
      // report names the word the reviewer wrote, because "unknown" alone does
      // not say what it was.
      const written =
        entry && typeof entry === 'object' && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).kind
          : undefined;
      // A kind the schema refused is named with the word that was sent — the
      // strict contract does not read a phrase as a kind, and a reader has to
      // know the answer was "Confirmed behavioral change" and not a kind.
      const kindRefused = parsed.error.issues.some(
        (issue) => issue.path.at(-1) === 'kind' && issue.code === 'invalid_value',
      );
      const note = kindRefused
        ? `kind is not one of ${DECISION_KINDS.join('|')}${kindNoteOf(written)}`
        : notesOf(parsed.error).join(', ');
      invalid.push(`decisions[${index}]: ${note}`);
      return;
    }
    const value = parsed.data;
    decisions.push({
      id: decisionId(value.decision),
      kind: value.kind,
      decision: value.decision,
      previous: value.previous,
      rationale: value.rationale,
      consequence: value.consequence,
      risk: value.risk,
      needsHuman: value.needsHuman,
      reportedBy: [role],
    });
  });
  return { decisions, invalid };
}

/**
 * Merge the decisions of the roles.
 *
 * Two roles that report the same decision report it once: the account of the
 * first one is kept, the roles that reported it are named, and the flag of the
 * human wins when one of them asks for it.
 */
export function dedupeDecisions(decisions: Decision[]): Decision[] {
  const merged = new Map<string, Decision>();
  for (const decision of decisions) {
    const known = merged.get(decision.id);
    if (!known) {
      merged.set(decision.id, { ...decision });
      continue;
    }
    known.reportedBy = [...new Set([...known.reportedBy, ...decision.reportedBy])];
    known.needsHuman = known.needsHuman || decision.needsHuman;
    // The most concrete kind wins: a change of behavior is more than an
    // assumption.
    if (DECISION_KINDS.indexOf(decision.kind) < DECISION_KINDS.indexOf(known.kind)) {
      known.kind = decision.kind;
    }
  }
  return [...merged.values()];
}

/**
 * Parse the answer of a verification pass.
 *
 * A verdict without an id belongs to no finding, and a verdict without a
 * state is no verdict: both are invalid.
 *
 * An answer may carry more than one payload: the payload that carries the
 * answer is the one that is read.
 */
/**
 * Parse the answer of a verification pass from a structured value.
 *
 * The envelope is the contract of the request: a closed object of the
 * verdicts. A bare list of them is what a hand-written answer may look like,
 * and the text parser reads it; the pipeline asked for the object and gets
 * the object or nothing.
 */
export function parseVerdictsFromValue(value: unknown): ParsedVerdicts {
  const shell = StrictVerificationShellSchema.safeParse(value);
  if (!shell.success) {
    return { verdicts: [], invalid: notesOf(shell.error) };
  }
  return parseVerdictEntries(shell.data.verdicts, StrictVerdictSchema);
}

/** The payload of a verification answer before the envelope is judged. */
function parseVerdictsUnchecked(value: unknown): ParsedVerdicts {
  if (Array.isArray(value)) {
    return parseVerdictEntries(value);
  }
  if (!value || typeof value !== 'object') {
    return { verdicts: [], invalid: ['the structured answer is not an object of verdicts'] };
  }
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.verdicts)) {
    return {
      verdicts: [],
      invalid: ['the structured answer carries a verdicts field that is not a list of verdicts'],
    };
  }
  return parseVerdictEntries(record.verdicts);
}

export function parseVerdicts(text: string): ParsedVerdicts {
  const { candidates, exhausted } = jsonCandidates(text);
  const notes = exhausted
    ? [
        `the answer carries more than ${MAX_JSON_CANDIDATES} delimiters without JSON — the payload may be missed`,
      ]
    : [];
  // The answer of a verifier is chosen like the answer of a reviewer: the last
  // payload that is not an example of the format. A payload that carries more
  // verdicts is not the answer — an example of the format may carry more than
  // the answer does, and a finding confirmed by an example is a finding that
  // nobody verified. An answer that carries nothing but an example has not
  // answered, and the step of the verifier fails.
  //
  // The answer is chosen before it is read: a malformed answer is the answer,
  // and it fails the step instead of falling back to an earlier payload. A
  // verifier that answers "verdicts": "confirmed" would otherwise leave the
  // finding confirmed by the example of the format.
  const answer = answerCandidate(candidates, carriesTheShapeOfAVerdictionAnswer);
  if (!answer) {
    return {
      verdicts: [],
      invalid: ['the answer contains no JSON payload of verdicts', ...notes],
    };
  }
  const parsed = parseVerdictsUnchecked(answer.value);
  return { verdicts: parsed.verdicts, invalid: [...parsed.invalid, ...notes] };
}

/**
 * The verdicts of one payload of an answer.
 *
 * The schema is the one of the caller: the structured answer is read strictly,
 * and the text parser normalises the verdict a person wrote.
 */
function parseVerdictEntries(
  entries: unknown[],
  schema: typeof VerdictSchema | typeof StrictVerdictSchema = VerdictSchema,
): ParsedVerdicts {
  const verdicts: VerificationVerdict[] = [];
  const invalid: string[] = [];
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') {
      invalid.push(`verdicts[${index}]: the entry is not an object`);
      return;
    }
    const parsedVerdict = VerdictSchema.safeParse(entry);
    if (!parsedVerdict.success) {
      // The state of a finding is the word the verifier answers in prose: a
      // state nobody knows is named as such, and the rest of the entry with it.
      const raw = (entry ?? {}) as Record<string, unknown>;
      const known = typeof raw.verdict === 'string' ? raw.verdict.trim().toLowerCase() : '';
      const note = (VERIFICATIONS as readonly string[]).includes(known)
        ? notesOf(parsedVerdict.error).join(', ')
        : 'verdict missing or unknown';
      invalid.push(`verdicts[${index}]: ${note}`);
      return;
    }
    const value = parsedVerdict.data;
    verdicts.push({
      id: value.id,
      verdict: value.verdict,
      evidence: value.evidence,
      ...(value.note ? { note: value.note } : {}),
    });
  });

  return { verdicts, invalid };
}

/**
 * Parse the answer of the advisory assessment.
 *
 * The answer is the contract of the stage (`AssessmentOutputSchema`) and
 * nothing else: one reading of the answer for the request, the parser and the
 * types. An entry that does not pass it is named as a whole — an item whose
 * list is half readable is not a plan item with half a list, it is a broken
 * answer — and it never becomes advice.
 *
 * A plan item is the work, not the priority: an item that omits its kind is
 * broken like an item that omits its title. The kind of a work and the urgency
 * of it are two fields, and neither stands in for the other.
 */
export function parseAssessmentFromValue(value: unknown): ParsedImprovements {
  // The shell first: the answer is an object of the two lists, and the schema
  // that judges it is the schema of the shell — not a hand-written copy of it.
  // A shell that fails is an answer of another shape: there is no list to
  // read, and the entries are never looked at.
  // The shell is the schema of the request itself — the one the backend
  // validated the answer against — so there is nothing for the parser to
  // forgive: the same contract judges the answer here.
  const shell = AssessmentOutputSchema.safeParse(value);
  if (!shell.success) {
    // The shell is all-or-nothing: an answer whose lists are not there is an
    // answer of another shape, and nothing of it was read — not even the list
    // that happens to be present.
    return {
      recommendations: [],
      invalid: notesOf(shell.error),
      missing: true,
    };
  }

  // Every item is judged on its own: the plan is advice, and one broken item is
  // not a reason to throw away the advice that was read. The broken items are
  // named and left out — an item is never repaired into something its author
  // did not write.
  const recommendations: ReviewImprovement[] = [];
  const rejected: RejectedIdea[] = [];
  const invalid: string[] = [];
  shell.data.recommendations.forEach((entry, index) => {
    const parsed = PlanItemSchema.safeParse(entry);
    if (!parsed.success) {
      invalid.push(`recommendations[${index}]: ${notesOf(parsed.error).join(', ')}`);
      return;
    }
    recommendations.push(toPlanItem(parsed.data));
  });
  shell.data.rejected.forEach((entry, index) => {
    const parsed = RejectedIdeaSchema.safeParse(entry);
    if (!parsed.success) {
      invalid.push(`rejected[${index}]: ${notesOf(parsed.error).join(', ')}`);
      return;
    }
    rejected.push(parsed.data);
  });

  const plan = planGraph(recommendations);
  return {
    recommendations: plan.items,
    invalid: [...invalid, ...plan.invalid],
    missing: false,
    ...(rejected.length > 0 ? { rejected } : {}),
  };
}

/** The plan item of the answer, as the model of the pipeline. */
function toPlanItem(item: PlanItemOutput): ReviewImprovement {
  return {
    id: item.id,
    title: item.title,
    rationale: item.rationale,
    evidence: item.evidence,
    benefit: item.benefit,
    scope: item.scope,
    priority: item.priority,
    kind: item.kind,
    findingIds: item.findingIds,
    separateWork: item.separateWork,
    ...(item.existingSolution ? { existingSolution: item.existingSolution } : {}),
    ...(item.dependsOn && item.dependsOn.length > 0 ? { dependsOn: item.dependsOn } : {}),
    acceptanceCriteria: item.acceptanceCriteria,
    nonGoals: item.nonGoals,
  };
}

/** Backward-compatible alias: the answer of the assessment, parsed once. */
export function parseImprovementRecommendationsFromValue(value: unknown): ParsedImprovements {
  return parseAssessmentFromValue(value);
}

/**
 * The answer of the assessment, read from the text a tool or a person wrote.
 *
 * The payload is the last one of the answer that carries the key — an example
 * of the format is not the answer — and it is read by the same contract as the
 * structured answer.
 */
export function parseImprovementRecommendations(text: string): ParsedImprovements {
  const { candidates, exhausted } = jsonCandidates(text);
  const notes = exhausted
    ? [
        `the answer carries more than ${MAX_JSON_CANDIDATES} delimiters without JSON — the payload may be missed`,
      ]
    : [];
  const answer = answerCandidate(candidates, carriesTheShapeOfARecommendationAnswer);
  if (!answer) {
    return {
      recommendations: [],
      invalid: ['the answer contains no JSON payload of recommendations', ...notes],
      missing: true,
    };
  }
  const parsed = parseAssessmentFromValue(answer.value);
  return { ...parsed, invalid: [...parsed.invalid, ...notes] };
}

/**
 * The graph of the plan — one operation, so that the check of the graph and
 * the order of the plan cannot disagree about what a valid plan is.
 *
 * 1. the items whose id more than one item uses are dropped;
 * 2. an item that depends on itself or on an item that is not in the plan is
 *    dropped;
 * 3. the items of a cycle are dropped;
 * 4. the items that waited for a dropped item are dropped as well;
 * 5. the survivors are returned in the order of their dependencies.
 *
 * The steps are repeated until nothing is dropped: the length of a chain of
 * dependencies is not a limit — a plan of a hundred items that wait for
 * another one is as readable as a plan of two, and an arbitrary bound would
 * throw away a correct plan because of its length.
 *
 * A dependency names the items by their id, so the graph is readable whatever
 * the titles are: the title is a text for a reader and two items may carry
 * the same one, while the id names one item. A plan that breaks that rule is
 * reported and the offending items are dropped: a dependency on an item nobody
 * can name does not order anything, and an item that depends on itself cannot
 * land at all.
 */
function planGraph(items: readonly ReviewImprovement[]): {
  items: ReviewImprovement[];
  invalid: string[];
} {
  const invalid: string[] = [];
  let current = [...items];
  // Every pass drops at least one item, so the loop ends — a plan that drops
  // nothing is a plan that holds.
  for (;;) {
    const counts = new Map<string, number>();
    for (const item of current) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);

    const dropped = new Set<string>();
    const reasons = new Map<string, string>();
    const drop = (id: string, reason: string): void => {
      if (dropped.has(id)) return;
      dropped.add(id);
      reasons.set(id, reason);
    };

    for (const item of current) {
      if ((counts.get(item.id) ?? 0) > 1) {
        drop(item.id, 'the id is used by more than one item');
      }
      for (const dependency of item.dependsOn ?? []) {
        if (dependency === item.id) {
          drop(item.id, 'the item depends on itself');
        } else if (!counts.has(dependency)) {
          drop(item.id, `the item depends on "${dependency}", which is not an item of the plan`);
        }
      }
    }

    const survivors = current.filter((item) => !dropped.has(item.id));
    for (const id of cycleIds(survivors)) {
      drop(id, 'the dependencies of the item form a cycle');
    }
    // The items of a cycle leave the plan with the ones that do not hold.
    const kept = survivors.filter((item) => !dropped.has(item.id));
    if (dropped.size === 0) {
      current = kept;
      break;
    }

    for (const [id, reason] of reasons) {
      const item = current.find((entry) => entry.id === id);
      const title = item ? ` ("${item.title}")` : '';
      invalid.push(`recommendations: the item "${id}"${title} was dropped — ${reason}`);
    }
    current = kept;
  }

  // The order of the survivors — and the guarantee that it is one: an item
  // that cannot land is dropped and named, never placed as it is.
  const ordered = orderOfPlan(current);
  if (ordered.length !== current.length) {
    const placed = new Set(ordered.map((item) => item.id));
    for (const item of current) {
      if (placed.has(item.id)) continue;
      invalid.push(
        `recommendations: the item "${item.id}" ("${item.title}") was dropped — the dependencies of the item form a cycle`,
      );
    }
  }
  return { items: ordered, invalid };
}

/**
 * The order of the items of a plan that holds.
 *
 * An item comes after the items it depends on: the dependencies decide the
 * order, and the original array order is the stable tie-breaker between
 * independent items.
 */
function orderOfPlan(items: readonly ReviewImprovement[]): ReviewImprovement[] {
  const byId = new Map<string, ReviewImprovement>();
  for (const item of items) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const placed = new Set<string>();
  const ordered: ReviewImprovement[] = [];
  const remaining = items.map((item, index) => ({ item, index }));
  while (remaining.length > 0) {
    const ready = remaining.filter(({ item }) =>
      (item.dependsOn ?? []).every((id) => !byId.has(id) || placed.has(id)),
    );
    // Nothing is ready: the items that are left wait for each other. The graph
    // has already dropped the cycles, so this is the last guard — and the
    // items that are left out are named by the caller.
    if (ready.length === 0) break;
    // Independent ready items keep their original order.
    ready.sort((a, b) => a.index - b.index);
    for (const entry of ready) {
      ordered.push(entry.item);
      placed.add(entry.item.id);
      remaining.splice(remaining.indexOf(entry), 1);
    }
  }
  return ordered;
}

/**
 * Check the graph of the plan once more — after the grounding.
 *
 * The grounding removes items: an item that names a finding the review does
 * not have leaves the plan, and the items that waited for it are left with a
 * dependency on nothing. The graph is checked again here: an unknown
 * dependency, a self-dependency and a cycle are found, and the offending
 * items are dropped and named — a plan never points at an item that is not
 * there.
 */
export function reconcilePlan(items: readonly ReviewImprovement[]): {
  items: ReviewImprovement[];
  invalid: string[];
} {
  return planGraph([...items]);
}

/**
 * The required work of the plan that the confirmed findings do not support.
 *
 * The priority of an item says how urgent it is, and `REQUIRED` means one
 * thing: the item is the fix of a **confirmed** finding. The link is
 * explicit — an item names the findings it fixes in `findingIds` — and an
 * item that claims to be required and names no confirmed finding is not
 * required work: it is an improvement nobody is blocked by, and it is demoted
 * instead of standing in the way of the change.
 *
 * An item that names a finding the review does not have is refused: the plan
 * would point at something that does not exist.
 *
 * The demotion is never silent: the titles of the demoted items are returned
 * with the plan, and the report names them.
 *
 * The ids are compared exactly. A substring of a title is not a link: the
 * title is a text, and the id of a finding may appear in it by accident.
 */
export function groundRequirements(
  items: readonly ReviewImprovement[],
  findings: { readonly known: readonly string[]; readonly confirmed: readonly string[] },
): { items: ReviewImprovement[]; demoted: string[]; unknown: string[] } {
  const demoted: string[] = [];
  const unknown: string[] = [];
  const known = new Set(findings.known);
  const confirmed = new Set(findings.confirmed);
  const grounded: ReviewImprovement[] = [];
  for (const item of items) {
    const ids = item.findingIds ?? [];
    if (ids.some((id) => !known.has(id))) {
      unknown.push(item.title);
      continue;
    }
    if (item.priority !== 'REQUIRED') {
      grounded.push(item);
      continue;
    }
    if (!ids.some((id) => confirmed.has(id))) {
      demoted.push(item.title);
      grounded.push({ ...item, priority: 'RECOMMENDED' });
      continue;
    }
    grounded.push(item);
  }
  return { items: grounded, demoted, unknown };
}

/**
 * The plan in the order of its dependencies.
 *
 * An item comes after the items it depends on: the dependencies decide the
 * order, and the original array order is the stable tie-breaker between
 * independent items. An item whose dependency is not in the plan — the graph
 * of the plan has already refused it — is placed as it is, and never blocks
 * the items that come after it.
 *
 * The graph of the plan is the same operation that validates it: an item that
 * does not hold never gets an order, and a plan that cannot be read is empty
 * instead of being an order that only looks like one.
 */
export function orderPlan(items: readonly ReviewImprovement[]): ReviewImprovement[] {
  return planGraph(items).items;
}

/**
 * The ids of the items that depend on each other in a cycle.
 *
 * A cycle is a set of items that wait for each other: none of them can land
 * first. The items of the cycle are named, and the plan drops them.
 */ function cycleIds(items: ReviewImprovement[]): string[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const state = new Map<string, 'visiting' | 'done'>();
  const cycles = new Set<string>();

  const visit = (id: string, stack: string[]): void => {
    state.set(id, 'visiting');
    stack.push(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dependency)) continue;
      if (state.get(dependency) === 'visiting') {
        for (const member of stack.slice(stack.indexOf(dependency))) cycles.add(member);
      } else if (state.get(dependency) === undefined) {
        visit(dependency, stack);
      }
    }
    stack.pop();
    state.set(id, 'done');
  };

  for (const item of items) {
    if (state.get(item.id) === undefined) visit(item.id, []);
  }
  return [...cycles];
}

/**
 * Whether a payload carries the shape of an answer of the assessment.
 *
 * A bare list is the answer of an assessment that answered without the key.
 * The shape of its entries is not a part of the shape of the answer: the
 * answer is chosen before it is read, and a malformed entry of the answer is
 * reported by the parser of the entries instead of hiding the answer and
 * letting an earlier payload answer in its place. Only a list of the prose — a
 * list of strings — is no answer at all.
 */
function carriesTheShapeOfARecommendationAnswer(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0 || value.some((entry) => typeof entry !== 'string');
  }
  if (!value || typeof value !== 'object') return false;
  // The presence of the key marks the payload of the answer, not its value: a
  // recommendations field that is not a list is a malformed answer, and it must
  // not pass as an answer without recommendations.
  return 'recommendations' in (value as Record<string, unknown>);
}

/** The severity of the most grave of two severities. */
function worstSeverity(a: FindingSeverity, b: FindingSeverity): FindingSeverity {
  // The order of the severities is the order of the contract: the first one
  // is the most grave.
  return SEVERITIES.indexOf(a) <= SEVERITIES.indexOf(b) ? a : b;
}

/**
 * How much two titles overlap — one is the same defect when they overlap.
 *
 * The coverage of the shorter title and the coverage of the longer one both
 * count: a title that is swallowed by a much longer one is a different
 * defect, not the same one written twice.
 *
 * shortcut: two titles that differ by a single word still merge — no token
 * metric separates "reaches shell" from "reaches shell command". Upgrade to a
 * comparison of the claims themselves when a review reports two defects of one
 * place as one.
 */
function overlap(a: string, b: string): number {
  const tokensA = tokensOf(a);
  const tokensB = tokensOf(b);
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let shared = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) shared += 1;
  }
  return Math.min(shared / tokensA.size, shared / tokensB.size);
}

/** The state that wins when two states of the same finding disagree. */
function strongestState(a: FindingVerification, b: FindingVerification): FindingVerification {
  if (a === b) return a;
  // A confirmed finding and a rejected one contradict each other: neither
  // can be taken — the finding stays unverified.
  if ((a === 'confirmed' && b === 'rejected') || (a === 'rejected' && b === 'confirmed')) {
    return 'unverified';
  }
  return a === 'confirmed' || b === 'confirmed' ? 'confirmed' : 'unverified';
}

/**
 * Normalize and deduplicate the findings of the reviewers.
 *
 * Two reviewers that describe the same defect at the same place report it
 * once: the most grave severity wins, the evidence of both is kept and the
 * roles that reported it are named.
 */
export function dedupeFindings(findings: Finding[]): Finding[] {
  // Every title that was merged into a finding is kept: the overlap of the
  // titles is not transitive, so a finding that overlaps a merged title is the
  // same defect even when it does not overlap the title that was kept.
  const merged: { finding: Finding; titles: string[] }[] = [];
  for (const finding of findings) {
    const twin = merged.find(
      (entry) =>
        entry.finding.file === finding.file &&
        entry.finding.line === finding.line &&
        entry.titles.some((title) => overlap(title, finding.title) >= 0.6),
    );
    if (!twin) {
      merged.push({ finding: { ...finding }, titles: [finding.title] });
      continue;
    }
    const other = twin.finding;
    other.severity = worstSeverity(other.severity, finding.severity);
    other.evidence = [...new Set([...other.evidence, ...finding.evidence])];
    other.reportedBy = [...new Set([...other.reportedBy, ...finding.reportedBy])];
    other.verification = strongestState(other.verification, finding.verification);
    if (!other.verificationNote && finding.verificationNote) {
      other.verificationNote = finding.verificationNote;
    }
    if (!other.fix && finding.fix) other.fix = finding.fix;
    twin.titles.push(finding.title);
  }
  return merged.map((entry) => entry.finding);
}
