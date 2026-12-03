/**
 * The output contract of the stages of a review — one definition for three jobs.
 *
 * A stage of the pipeline asks the backend for a structured answer, and the
 * answer is read at the trust boundary of the application. Both of those are
 * the same contract, so it is written once, in Zod:
 *
 * - the schema of the request comes from it (`z.toJSONSchema`), so the value
 *   the CLI validates and the value the parser accepts cannot drift apart;
 * - the parser validates with it (`safeParse`), so what the parser reads is
 *   what the schema promised — there is no second reading of the shape;
 * - the TypeScript types of the parsed value are inferred from it
 *   (`z.infer`), so the model of the answer is the schema and not a copy of
 *   it that may fall out of date.
 *
 * The parsing schema is more forgiving than the JSON Schema of the request —
 * it accepts a severity in any case and a single string of evidence as a list
 * of one — because the text parsers read answers that were written by hand.
 * The strict part of the schema is the part the model is asked for, and
 * `io: 'output'` of Zod emits it: the request asks the model for the values
 * the parser stores.
 */

import { z } from 'zod';

/** The pattern of a text that is not only whitespace. */
const NON_EMPTY = /\S/;

/**
 * The keys of an answer and nothing else.
 *
 * A closed schema forbids the keys it does not declare. The JSON Schema of the
 * request says so already, but an answer that reaches the parser has passed
 * it only when the CLI of the backend did the validation — a plain object off
 * the disk, or an answer of the text parser, has not. The keys are therefore
 * dropped here, in the one definition both of them use: a closed schema in the
 * request and a closed schema in the parser cannot disagree.
 *
 * `z.strictObject` is the whole of it: it refuses an unknown key at parse
 * time and emits `additionalProperties: false`, so a `.catchall(z.never())`
 * beside it would restate the same rule and change nothing.
 */
const closed = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

/**
 * A text the pipeline reads: the ends are trimmed, and it is not empty.
 *
 * The pattern is what the JSON Schema of the request carries: `minLength: 1`
 * accepts a single space, and `trim()` alone leaves the emitted schema saying
 * nothing about the whitespace the parser refuses. `.regex` is the only way
 * to put `\S` into the schema, so it is not redundant — it is the contract
 * the model is held to. Together they accept exactly a string of one character
 * that is not whitespace, which is what `\S` and `minLength: 1` mean.
 */
const text = () => z.string().trim().min(1).regex(NON_EMPTY);

/** A text that may be empty or absent. */
const freeText = () => z.string().trim();

/** A list of texts, each one not empty. */
const texts = () => z.array(text());

/** A value the very schema above emits, as a JSON Schema. */
export function toJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io: 'output',
    reused: 'inline',
  }) as Record<string, unknown>;
}

/** The severities of the report format, from the most to the least grave. */
export const SEVERITIES = ['BLOCKING', 'MAJOR', 'MINOR', 'INFO'] as const;

/** The categories a finding can carry. */
export const CATEGORIES = [
  'correctness',
  'security',
  'architecture',
  'maintainability',
  'tests',
  'compatibility',
  'scope',
  'other',
] as const;

/** The states a verification can produce. */
export const VERIFICATIONS = ['unverified', 'confirmed', 'rejected'] as const;

/**
 * The kinds of an implicit decision.
 *
 * A kind that is not one of these four is no kind: the schema refuses it, and
 * the step of the role fails. It is not read as `implicit` — a value nobody
 * could classify is a broken answer, and calling it implicit would hide the
 * mistake behind the one kind that says "somebody should look at this".
 */
export const DECISION_KINDS = ['behavior_change', 'intended', 'implicit', 'assumption'] as const;

/** The kinds of the work of a plan item. */
export const IMPROVEMENT_KINDS = ['fix', 'refactor', 'reuse', 'test', 'docs'] as const;

/** How urgent the work of a plan item is. */
export const IMPROVEMENT_PRIORITIES = ['REQUIRED', 'RECOMMENDED', 'OPTIONAL'] as const;

export type FindingSeverity = (typeof SEVERITIES)[number];
export type FindingCategory = (typeof CATEGORIES)[number];
export type FindingVerification = (typeof VERIFICATIONS)[number];
export type DecisionKind = (typeof DECISION_KINDS)[number];
export type ImprovementKind = (typeof IMPROVEMENT_KINDS)[number];
export type ImprovementPriority = (typeof IMPROVEMENT_PRIORITIES)[number];

/** A severity in any case — the report writes it in capitals. */
const severitySchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
  z.enum(SEVERITIES),
);

/** A category in any case — a category nobody knows is `other`. */
const categorySchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value === undefined || value === null ? 'other' : value;
  const known = value.trim().toLowerCase();
  return (CATEGORIES as readonly string[]).includes(known) ? known : 'other';
}, z.enum(CATEGORIES));

/** A verdict in any case. */
const verdictSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.enum(VERIFICATIONS),
);

/** The evidence: one string is a list of one, and a text of spaces is no evidence. */
const evidenceSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    const one = value.trim();
    return one === '' ? [] : [one];
  }
  return value;
}, z.array(text()));

/**
 * A line number — a number, or a string that holds one.
 *
 * A value that is there but is not a line is left as it is, so the schema says
 * what is wrong with it: `12garbage` is not a line 12, and a line of the text
 * `12` is. An absent value is absent.
 */
const lineSchema = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
}, z.number().int().positive().optional());

/** A boolean that a hand-written answer may carry as a word. */
const looseBoolean = (yes: readonly string[], no: readonly string[]) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const word = value.trim().toLowerCase();
    if (yes.includes(word)) return true;
    if (no.includes(word)) return false;
    return value;
  }, z.boolean());

/* ── the strict contract of a structured answer ──────────────────────
 *
 * A stage that asked for a schema gets back the value the CLI validated
 * against that schema. The parser of that value reads it strictly: the value
 * is what the request promised, and a parser that accepts what the schema
 * refuses is a second contract — the drift this file exists to prevent.
 *
 * The tolerant schemas below them read an answer that was written by hand or
 * by another tool: a severity in any case, a category nobody knows, the
 * evidence as one string, a line as a number in a string. Normalising such an
 * answer is the point of the text parsers, and it is not the point of the
 * pipeline.
 */

/** A severity as the report writes it: in capitals, one of the four. */
const strictSeverity = z.enum(SEVERITIES);

/** A category of the report: one of the known ones, nothing else. */
const strictCategory = z.enum(CATEGORIES);

/** A verdict as the report writes it. */
const strictVerdict = z.enum(VERIFICATIONS);

/** A line number: an integer of at least one, and not a text. */
const strictLine = z.number().int().positive();

/** One finding of a reviewer, read strictly. */
export const StrictFindingSchema = closed({
  title: text(),
  severity: strictSeverity,
  category: strictCategory,
  file: z.string().optional(),
  line: strictLine.optional(),
  endLine: strictLine.optional(),
  problem: text(),
  impact: text(),
  evidence: z.array(text()),
  fix: z.string().optional(),
});

/** One implicit decision, read strictly: the kind is one of the four. */
export const StrictDecisionSchema = closed({
  decision: text(),
  kind: z.enum(DECISION_KINDS),
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});

/** The answer of a reviewer, read strictly: its two lists, and nothing else. */
export const StrictReviewerOutputSchema = closed({
  findings: z.array(StrictFindingSchema),
  decisions: z.array(StrictDecisionSchema),
});

/**
 * The shell of a reviewer answer — the shape the parser judges as a whole.
 *
 * The envelope is all-or-nothing and the entries are not: a reviewer that
 * lost one finding produced the others, and the step fails while the findings
 * it did produce stay. The entries are therefore open here and validated one
 * by one with the strict schemas above — the request still asks for the
 * closed object of both lists, and a bare list is an answer of another shape.
 */
export const StrictReviewerShellSchema = closed({
  findings: z.array(z.unknown()),
  decisions: z.array(z.unknown()),
});

/** One verdict of the verification, read strictly. */
export const StrictVerdictSchema = closed({
  id: text(),
  verdict: strictVerdict,
  evidence: text(),
  note: z.string().optional(),
});

/** The answer of the verification, read strictly: its list of verdicts. */
export const StrictVerificationOutputSchema = closed({
  verdicts: z.array(StrictVerdictSchema),
});

/**
 * The shell of the verification answer.
 *
 * The same rule as the reviewer and the assessment: the envelope is checked
 * as a whole and the entries one by one, so a verifier that malformed one
 * verdict still settles the others — a confirmation is not lost because a
 * neighbour carried no evidence.
 */
export const StrictVerificationShellSchema = closed({
  verdicts: z.array(z.unknown()),
});

/**
 * One finding of a reviewer.
 *
 * The kind of the work is the words of the report: a severity in any case, a
 * category nobody knows is `other`, and the evidence as one string or a list.
 */
export const FindingSchema = closed({
  title: text(),
  severity: severitySchema,
  category: categorySchema,
  file: freeText().optional(),
  line: lineSchema,
  endLine: lineSchema,
  problem: text(),
  impact: text(),
  evidence: evidenceSchema,
  fix: freeText().optional(),
});

/** The words a reviewer may use for a kind of decision. */
const DECISION_KIND_WORDS: Record<string, DecisionKind> = {
  behaviorchange: 'behavior_change',
  behavioralchange: 'behavior_change',
  confirmedbehavioralchange: 'behavior_change',
  behaviourchange: 'behavior_change',
  confirmedbehaviourchange: 'behavior_change',
  intended: 'intended',
  intendeddecision: 'intended',
  implicit: 'implicit',
  implicitdecision: 'implicit',
  assumption: 'assumption',
  unverifiedassumption: 'assumption',
};

/** The family of the words of a kind — what a phrase about it carries. */
const DECISION_KIND_FAMILIES: ReadonlyArray<readonly [string, DecisionKind]> = [
  ['behavio', 'behavior_change'],
  ['intent', 'intended'],
  ['implicit', 'implicit'],
  ['assum', 'assumption'],
];

/**
 * The kind of a decision — an unknown kind is no kind.
 *
 * A reviewer that answers in prose writes the kind as a phrase ("an explicit
 * behavioral change"), and the phrase is still the kind the schema names. A
 * phrase that carries two families is the kind of its head: "an implicit
 * assumption" is an assumption. The union of the kinds is the example of the
 * schema and never a kind — it carries all of them.
 */
export function decisionKindOf(value: unknown): DecisionKind | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.toLowerCase().trim();
  if (!raw) return undefined;
  if (raw.includes('|')) return undefined;
  const word = raw.replace(/[^a-z0-9]/g, '');
  const exact = DECISION_KIND_WORDS[word];
  if (exact) return exact;
  const families = DECISION_KIND_FAMILIES.filter(([marker]) => word.includes(marker));
  if (families.length === 1) return families[0]?.[1];
  if (families.length === 2) {
    const head = families.reduce((later, family) =>
      word.lastIndexOf(family[0]) > word.lastIndexOf(later[0]) ? family : later,
    );
    return head[1];
  }
  return undefined;
}

/** A kind of a decision, read in the words of the report. */
const decisionKindSchema = z.preprocess(decisionKindOf, z.enum(DECISION_KINDS));

/** One implicit decision of the change. */
export const DecisionSchema = closed({
  decision: text(),
  kind: decisionKindSchema,
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});

/** The answer of a reviewer. */
export const ReviewerOutputSchema = closed({
  findings: z.array(FindingSchema),
  decisions: z.array(DecisionSchema),
});

/** One verdict of a verification pass. */
export const VerdictSchema = closed({
  id: text(),
  verdict: verdictSchema,
  evidence: text(),
  note: freeText().optional(),
});

/** The answer of a verification pass. */
export const VerificationOutputSchema = closed({
  verdicts: z.array(VerdictSchema),
});

/** An idea that was considered and left out of the plan. */
export const RejectedIdeaSchema = closed({
  title: text(),
  reason: text(),
});

/**
 * The id of a plan item — a key, not a text.
 *
 * The id is a key: the dependencies of the other items name it. A key with a
 * space in it is a text that pretends to be a key, and the dependencies of it
 * would never match — so it is no id. The prompt asks for a short slug in
 * lower case and dashes, and the schema says so.
 */
const planIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'an id is a slug of lowercase words and dashes');

/** The part of a plan item every kind of work carries. */
const planItemParts = {
  id: planIdSchema,
  title: text(),
  rationale: text(),
  evidence: texts().min(1),
  benefit: text(),
  scope: text(),
  priority: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
    z.enum(IMPROVEMENT_PRIORITIES),
  ),
  findingIds: texts(),
  separateWork: looseBoolean(['true', 'yes'], ['false', 'no']),
  dependsOn: texts().optional(),
  acceptanceCriteria: texts().min(1),
  nonGoals: texts(),
};

/** A maintained library or an existing capability of the project, if any. */
const existingSolution = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    text(),
  )
  .optional();

/**
 * One item of the remediation plan.
 *
 * The work that adopts an existing solution names it, and the schema says so
 * structurally: the `reuse` branch requires `existingSolution`, so the
 * conditional field of the JSON Schema is a discriminated union here and not a
 * rule the parser has to remember.
 */
export const PlanItemSchema = z.discriminatedUnion('kind', [
  closed({ ...planItemParts, kind: z.literal('reuse'), existingSolution: text() }),
  closed({ ...planItemParts, kind: z.literal('fix'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('refactor'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('test'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('docs'), existingSolution }),
]);

/**
 * The answer of the advisory assessment — the one contract of the stage.
 *
 * This is the schema of the request: it is what `chatgpt-use --output-schema`
 * validates the answer of the model against, before 10x-chat sees it. The
 * answer is a closed object of two lists and nothing else.
 *
 * The entries are left open on purpose (`z.any()` — no constraint in the
 * emitted JSON Schema). The plan is advice, and a plan item that misses a
 * field is a defect of that item, not of the advice next to it: the parser
 * judges each entry with `PlanItemSchema` / `RejectedIdeaSchema` and keeps
 * the entries it can read. A request schema that required a whole
 * `PlanItemSchema` would make the upstream validator reject the entire answer
 * for one broken item, and the partial reading the parser implements would be
 * unreachable through the real backend — two contracts that disagree about
 * whether a partly readable answer is readable at all.
 *
 * Neither list has a default: a Zod default fills an absent key at parse time,
 * but the schema of a request has no such notion — `required` is the
 * contract — and a parser that accepts what its request leaves out is a second
 * contract. An absent list is an absent list, reported as such: an answer
 * without its lists is not a plan that was partly read, it is an answer of
 * another shape, and nothing of it is read.
 */
export const AssessmentOutputSchema = closed({
  recommendations: z.array(z.any()),
  rejected: z.array(z.any()),
});

/** An issue of a value that did not pass a contract. */
interface Issue {
  path: PropertyKey[];
  code: string;
  message: string;
}

/**
 * The issues of a value, with the branches of a union flattened.
 *
 * A union of shapes answers with one issue per branch, and the message of the
 * union ("Invalid input") says nothing: the branch that got furthest says what
 * is wrong with the value. The branch with the fewest issues is that one — a
 * value that fails every branch of a union fails the one that fits it best the
 * least — and its issues are the issues of the value.
 */
function flattenIssues(issues: readonly Issue[]): Issue[] {
  return issues.flatMap((issue) => {
    const branches = (issue as Issue & { errors?: Issue[][] }).errors;
    if (issue.code !== 'invalid_union' || !Array.isArray(branches) || branches.length === 0) {
      return [issue];
    }
    const best = branches.reduce((fewest, branch) =>
      flattenIssues(branch).length < flattenIssues(fewest).length ? branch : fewest,
    );
    return flattenIssues(best);
  });
}

/** What an issue says, in the words of the report. */
function issueText(issue: Issue): string {
  // The message of a schema is its own: a slug, a rule the author wrote. Only
  // the messages of the type system are replaced — they speak of "input" and
  // of a value the reader cannot see.
  if (issue.code === 'invalid_type') {
    // A key that is not there and a key of another type are two mistakes, and
    // the reader has to know which one it is.
    const match = /expected (\w+), received (\w+)/.exec(issue.message);
    if (match === null) return 'missing';
    const [, expected, received] = match;
    return received === 'undefined' ? 'missing' : `must be ${expected}, got ${received}`;
  }
  // A key the answer may not carry: the shell is closed, and a key that is not
  // a part of the answer is not a field that was left out.
  if (issue.code === 'unrecognized_keys') {
    const keys = (issue as Issue & { keys?: string[] }).keys ?? [];
    return `carries ${keys.length === 1 ? 'a key' : 'keys'} the answer does not have: ${keys.join(', ')}`;
  }
  if (issue.code === 'too_small') return 'is empty';
  // The kind of a plan item is the discriminator of its union: the option it
  // was given is not one of the kinds of the work.
  if (
    issue.code === 'invalid_union' &&
    (issue as Issue & { discriminator?: string }).discriminator
  ) {
    const options = ((issue as Issue & { options?: unknown[] }).options ?? []).join('|');
    return `is not one of ${options}`;
  }
  // A value outside an enumeration: the options are the contract, and the
  // word that was sent is what the reader has to recognise. A model answers
  // "Confirmed behavioral change" where the schema asked for a kind, and a
  // report that says only "invalid option" hides the answer it judged.
  if (issue.code === 'invalid_value') {
    const [only] = (issue as Issue & { values?: unknown[] }).values ?? [];
    const options = ((issue as Issue & { values?: unknown[] }).values ?? []).join('|');
    const word = only === undefined ? undefined : (issue as Issue & { input?: unknown }).input;
    const wrote = typeof word === 'string' && word.length > 0 ? ` ("${word.slice(0, 80)}")` : '';
    return `is not one of ${options}${wrote}`;
  }
  return issue.message;
}

/**
 * The issues of an answer, grouped by the entry of the list they belong to.
 *
 * A reader is told which entry is broken and what is broken in it: the fields
 * of one entry are one note. An issue outside the list — the answer itself —
 * is a note of its own.
 */
export function notesOf(
  error: { issues: readonly Issue[] },
  list?: { key: string; count: number },
): string[] {
  const entries = new Map<number, string[]>();
  const rest: string[] = [];
  for (const issue of flattenIssues(error.issues)) {
    const [head, index, ...tail] = issue.path;
    const field = tail.join('.');
    const text = field === '' ? issueText(issue) : `${field} ${issueText(issue)}`;
    if (
      list === undefined ||
      head !== list.key ||
      typeof index !== 'number' ||
      index >= list.count
    ) {
      rest.push(issue.path.length === 0 ? text : `${issue.path.join('.')} ${issueText(issue)}`);
      continue;
    }
    const known = entries.get(index);
    if (known) known.push(text);
    else entries.set(index, [text]);
  }
  const notes = [...entries]
    .sort((a, b) => a[0] - b[0])
    .map(([index, fields]) => `${list?.key}[${index}]: ${fields.join(', ')}`);
  return [...notes, ...rest];
}

/** The parsed values of the contracts — the types of the pipeline. */
export type FindingOutput = z.infer<typeof FindingSchema>;
export type DecisionOutput = z.infer<typeof DecisionSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
export type VerdictOutput = z.infer<typeof VerdictSchema>;
export type VerificationOutput = z.infer<typeof VerificationOutputSchema>;
export type PlanItemOutput = z.infer<typeof PlanItemSchema>;
export type RejectedIdeaOutput = z.infer<typeof RejectedIdeaSchema>;
export type AssessmentOutput = z.infer<typeof AssessmentOutputSchema>;
