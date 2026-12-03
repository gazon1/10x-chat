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
} from './contracts/index.js';
import { type JsonCandidate, jsonCandidates, MAX_JSON_CANDIDATES } from './parsing/json.js';
import { planGraph } from './parsing/plan.js';
import {
  decisionId,
  findingId,
  normalizeDecision,
  normalizeTitle,
  tokensOf,
} from './parsing/text.js';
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

/** A non-empty string, or undefined. */
function textOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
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

// The plan is the domain of `parsing/plan.ts`: the parsers of this module read
// the answer, and what makes a plan valid belongs to the plan. The names stay
// here for the callers that read them from this module.
export { groundRequirements, orderPlan, reconcilePlan } from './parsing/plan.js';
// The identity of a finding and of a decision is read from the text itself:
// the words of this module parse the answer, and `parsing/text.ts` reads what
// the words mean. The names stay here for the callers of this module.
export { decisionId, findingId, normalizeDecision, normalizeTitle } from './parsing/text.js';
