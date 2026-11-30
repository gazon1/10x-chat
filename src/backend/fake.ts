import { readFileSync } from 'node:fs';
import type {
  AiBackend,
  BackendCapabilities,
  BackendFailure,
  BackendFailureKind,
  BackendOutcome,
  BackendRequest,
  BackendResponse,
  BackendStatus,
  BackendSubmission,
} from './contract.js';
import { SUBMISSIONS_OF_FAILURE } from './contract.js';

/**
 * The outcome of a rule: what it answers with, or how it fails.
 *
 * It is a rule without its prompt — the outcome of a resume is bound to the
 * request of the rule it recovers.
 */
export type FakeBackendOutcome = Omit<FakeBackendRule, 'prompt' | 'resume'>;

/**
 * A rule of the fake backend: what it does with a prompt.
 *
 * The first rule whose prompt matches wins. A prompt without a rule is
 * answered with the default answer.
 */
export interface FakeBackendRule {
  /**
   * The prompt this rule answers.
   *
   * It matches the prompt of the request and the bundle that starts with it
   * (the bundle of a request is the prompt plus the files).
   */
  prompt: string;
  /** The answer of the rule. */
  answer?: string;
  /** Structured answer for outputSchemaPath requests. */
  structured?: unknown;
  /** The failure of the rule — the request fails instead of being answered. */
  failure?: BackendFailureKind;
  /** The output the backend produced before the failure. */
  partial?: string;
  /** The answer is cut off. */
  truncated?: boolean;
  /**
   * What a resume of this rule produces.
   *
   * Without it a resume repeats the rule and fails the same way — the
   * recovery of a failed request cannot be tested.
   */
  resume?: FakeBackendOutcome;
}

/** What the fake backend supports. */
export const FAKE_BACKEND_CAPABILITIES: BackendCapabilities = Object.freeze({
  attachments: true,
  streaming: false,
  cancellation: true,
  conversationReuse: true,
  modelSelection: true,
  imageOutput: false,
  // The double answers a request with a structured value.
  structuredOutput: true,
  // The double keeps the session of a request apart: every request of a
  // session answers in a conversation of its own.
  sessionSelection: true,
});

/** The state of a request the fake backend knows. */
interface KnownRequest {
  request: BackendRequest;
  /** The answer — a failed request has none. */
  response?: BackendResponse;
  /** The failure of the request — a failed request has no answer. */
  failure?: BackendFailure;
  /** Whether the request reached the model. */
  submission: BackendSubmission;
  cancelled: boolean;
  /** The request is still running — a cancel can still reach it. */
  running: boolean;
}

/**
 * The default answer of a request that asks for a schema: a value the schema
 * accepts.
 *
 * The value is built from the schema itself: the required keys hold a value of
 * the type the schema declares for them, an enumeration answers with its first
 * value, an alternative answers with its first branch, and the constraints the
 * schema declares are honoured as far as the fake understands them. A backend
 * that answers with a value the schema refuses is not a backend with a
 * structured answer — the default of the fake has to fit the schema of the
 * request, like the answer of a real backend does.
 *
 * A schema that cannot be read — or one that describes a value the fake cannot
 * build — answers with the keys of every structured stage of a review: the
 * parsers pick the field they need.
 */
function defaultStructuredFor(schemaPath: string): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    const value = valueForSchema(parsed);
    if (value !== undefined) return value;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * The depth of the schemas the fake follows.
 *
 * A schema that refers to itself — directly or through its properties — has
 * no last value: the fake stops at this depth and answers with the fallback
 * of the stage instead of running forever.
 */
const MAX_SCHEMA_DEPTH = 32;

/**
 * A value the schema accepts.
 *
 * `undefined` means that the schema describes a value the fake cannot build.
 */
function valueForSchema(schema: Record<string, unknown>, depth = 0): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return undefined;
  // A constant: the value is the constant, and nothing else.
  if ('const' in schema) return schema.const;
  // An enumeration: its first value is a value the schema accepts.
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  // Every part of a conjunction holds at the same time: the parts are merged
  // into one schema, and the value has to fit all of them.
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return valueForSchema(mergedConjunction(schema), depth + 1);
  }
  // An alternative: the first branch of it describes a value of its own — and
  // the constraints of the root hold at the same time, so the branch is built
  // with them.
  for (const key of ['oneOf', 'anyOf'] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isRecord(branch)) continue;
      const value = valueForSchema(mergedWithRoot(schema, branch), depth + 1);
      if (value !== undefined) return value;
    }
  }
  const types = declaredTypesOf(schema);
  for (const type of types) {
    const value = emptyValueOfType(type, schema, depth);
    if (value !== undefined) return value;
  }
  // A schema that names no type but describes an object: the required keys.
  if (types.length === 0) {
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const required = requiredKeysOf(schema);
    if (required.length > 0 || Object.keys(properties).length > 0) {
      const value: Record<string, unknown> = {};
      for (const key of required) {
        const property = isRecord(properties[key]) ? properties[key] : {};
        value[key] =
          valueForSchema(property, depth + 1) ?? emptyValueOfType(undefined, property, depth + 1);
      }
      return value;
    }
  }
  return undefined;
}

/**
 * The schema of a conjunction — the parts of `allOf` merged into the schema
 * that holds them.
 *
 * The merged schema does not keep the `allOf` of the schema it comes from: a
 * schema that holds its own conjunction describes itself forever.
 */
function mergedConjunction(schema: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...schema };
  delete merged.allOf;
  const properties = isRecord(schema.properties) ? { ...schema.properties } : {};
  const required = [...requiredKeysOf(schema)];
  const parts = schema.allOf;
  if (!Array.isArray(parts)) return merged;
  for (const part of parts) {
    if (!isRecord(part)) continue;
    required.push(...requiredKeysOf(part));
    const partProperties = isRecord(part.properties) ? part.properties : {};
    for (const [key, value] of Object.entries(partProperties)) properties[key] = value;
  }
  merged.required = [...new Set(required)];
  merged.properties = properties;
  return merged;
}

/**
 * The branch of an alternative with the constraints of the root.
 *
 * The root and the branch hold at the same time: a value of the branch has
 * to carry the required keys of the root as well, and the properties of the
 * root are the properties of the value.
 */
function mergedWithRoot(
  root: Record<string, unknown>,
  branch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...branch };
  const rootProperties = isRecord(root.properties) ? root.properties : {};
  const branchProperties = isRecord(branch.properties) ? branch.properties : {};
  merged.properties = { ...rootProperties, ...branchProperties };
  merged.required = [...new Set([...requiredKeysOf(root), ...requiredKeysOf(branch)])];
  // The kind of the root holds at the same time as the kind of the branch: a
  // branch that names no kind of its own does not widen the root.
  if (declaredTypesOf(branch).length === 0 && declaredTypesOf(root).length > 0) {
    merged.type = root.type;
  }
  // The same holds for the enumeration of the root.
  if (!Array.isArray(merged.enum) && Array.isArray(root.enum)) merged.enum = root.enum;
  return merged;
}

/** The types a schema declares for a value — one type or several. */
function declaredTypesOf(schema: Record<string, unknown>): string[] {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type))
    return type.filter((entry): entry is string => typeof entry === 'string');
  return [];
}

/** The keys a schema requires. */
function requiredKeysOf(schema: Record<string, unknown>): string[] {
  return Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
}

/**
 * The empty value of a type — the value a schema of that type accepts.
 *
 * The constraints of the schema are honoured as far as the fake understands
 * them: a string that has to be longer than nothing is longer, a number that
 * has to be at least a bound is that bound, a number that has to be a multiple
 * of another one is the first multiple that fits, and an array that has to
 * hold items holds them.
 *
 * An object is built from its own schema: the required keys hold a value of
 * the type the schema declares for them.
 */
function emptyValueOfType(type: unknown, schema: Record<string, unknown> = {}, depth = 0): unknown {
  switch (type) {
    case 'string': {
      const minLength = numberConstraint(schema.minLength) ?? 0;
      return minLength > 0 ? 'x'.repeat(minLength) : '';
    }
    case 'number':
    case 'integer': {
      const minimum = numberConstraint(schema.minimum);
      const exclusive = numberConstraint(schema.exclusiveMinimum);
      let value = 0;
      if (minimum !== undefined) value = minimum;
      else if (exclusive !== undefined) value = exclusive + (type === 'integer' ? 1 : 0.5);
      // An integer is an integer: a bound of 2.5 asks for 3.
      if (type === 'integer') value = Math.ceil(value);
      const multiple = numberConstraint(schema.multipleOf);
      if (multiple !== undefined && multiple > 0) {
        value = Math.ceil(value / multiple) * multiple;
        if (type === 'integer') value = Math.round(value);
      }
      return value;
    }
    case 'boolean':
      return false;
    case 'null':
      return null;
    case 'object': {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const required = requiredKeysOf(schema);
      const value: Record<string, unknown> = {};
      for (const key of required) {
        const property = isRecord(properties[key]) ? properties[key] : {};
        value[key] =
          valueForSchema(property, depth + 1) ?? emptyValueOfType(undefined, property, depth + 1);
      }
      return value;
    }
    case 'array': {
      const items = schema.items;
      // A tuple: every position has a schema of its own.
      if (Array.isArray(items)) {
        const value = items.map((item) =>
          isRecord(item)
            ? (valueForSchema(item, depth + 1) ?? emptyValueOfType(undefined, item, depth + 1))
            : null,
        );
        const minItems = numberConstraint(schema.minItems) ?? value.length;
        while (value.length < minItems) value.push(null);
        return value;
      }
      const minItems = numberConstraint(schema.minItems) ?? 0;
      if (minItems <= 0) return [];
      const item = isRecord(items) ? valueForSchema(items, depth + 1) : undefined;
      if (item === undefined) return [];
      return Array.from({ length: minItems }, () => item);
    }
    default:
      return undefined;
  }
}

/** A numeric constraint of a schema — absent when the schema declares none. */
function numberConstraint(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Whether a value is a record — an object that is not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A deterministic backend for the unit and the pipeline tests.
 *
 * The same request always produces the same answer, and a rule decides the
 * failure a prompt produces — no network, no browser, no clock.
 */
export function createFakeBackend(rules: FakeBackendRule[] = []): AiBackend {
  const known = new Map<string, KnownRequest>();

  const ruleFor = (prompt: string): FakeBackendRule | undefined => {
    const target = prompt.trim();
    return rules.find((rule) => {
      const candidate = rule.prompt.trim();
      return target === candidate || target.startsWith(`${candidate}\n`);
    });
  };

  const answer = (request: BackendRequest, rule?: FakeBackendOutcome): BackendResponse => {
    let structured = rule?.structured;
    if (request.outputSchemaPath && structured === undefined && rule?.answer !== undefined) {
      try {
        structured = JSON.parse(rule.answer) as unknown;
      } catch {
        // Leave undefined: a schema-requesting test that supplies non-JSON
        // exercises the backend's missing-structured-result failure path.
      }
    }
    if (request.outputSchemaPath && structured === undefined && rule?.answer === undefined) {
      // Deterministic default for schema-driven tests that only stub the
      // prompts they care about: a value the schema of the request accepts.
      // A schema that cannot be read falls back to the union of the fields
      // of the structured stages — the parsers pick the field they need.
      structured =
        defaultStructuredFor(request.outputSchemaPath) ??
        ({
          findings: [],
          decisions: [],
          verdicts: [],
          recommendations: [],
        } as unknown);
    }
    const text =
      rule?.answer ??
      (structured !== undefined
        ? typeof structured === 'string'
          ? structured
          : JSON.stringify(structured)
        : `Fake answer for: ${request.prompt}`);
    return {
      requestId: request.requestId,
      conversationId: request.conversationId ?? `fake-conversation-${request.requestId}`,
      text,
      markdown: text,
      model: request.model,
      truncated: rule?.truncated === true,
      submission: 'submitted',
      ...(structured !== undefined ? { structured } : {}),
    };
  };

  const failureFor = (
    kind: BackendFailureKind,
    request: BackendRequest,
    rule?: FakeBackendOutcome,
  ): BackendFailure => {
    const submission = SUBMISSIONS_OF_FAILURE[kind][0];
    return {
      kind,
      message: `The fake backend failed with '${kind}'.`,
      submission,
      ...(rule?.partial ? { partialText: rule.partial } : {}),
      // A failure is not an empty answer: a request that reached the model
      // answered in a conversation, even when the answer was unusable.
      ...(submission === 'not_submitted'
        ? {}
        : { conversationId: request.conversationId ?? `fake-conversation-${request.requestId}` }),
    };
  };

  /**
   * A failure of the fake backend.
   *
   * The state of a failure always is one its kind allows: a failure that
   * contradicts itself cannot be used.
   */
  const failure = (
    kind: BackendFailureKind,
    message: string,
    submission: BackendSubmission,
  ): BackendFailure => {
    const allowed = SUBMISSIONS_OF_FAILURE[kind];
    return {
      kind,
      message,
      submission: allowed.includes(submission) ? submission : allowed[0],
    };
  };

  const run = async (
    request: BackendRequest,
    override?: FakeBackendOutcome,
  ): Promise<BackendOutcome<BackendResponse>> => {
    const rule = override ?? ruleFor(request.prompt);
    const previous = known.get(request.requestId);
    // The state of the request follows the failure the rule produces: a
    // backend that is busy or not there never sent the request — the state
    // says so from the start, not only after the failure.
    const submission: BackendSubmission = rule?.failure
      ? SUBMISSIONS_OF_FAILURE[rule.failure][0]
      : 'submitted';
    // Only a request that reached the model runs: there is nothing to cancel
    // in a request the backend refused.
    const running = submission === 'submitted';
    // The request runs now: a cancel that arrives before the answer ends it.
    known.set(request.requestId, {
      request,
      submission,
      cancelled: previous?.cancelled === true && running,
      running,
    });
    // The yield opens the window in which a cancel reaches the request.
    await Promise.resolve();
    if (running && known.get(request.requestId)?.cancelled === true) {
      const failure: BackendFailure = {
        kind: 'cancelled',
        message: 'The request was cancelled.',
        submission: 'submitted',
      };
      known.set(request.requestId, {
        request,
        failure,
        submission: 'submitted',
        cancelled: true,
        running: false,
      });
      return { ok: false, failure };
    }
    if (rule?.failure) {
      const failure = failureFor(rule.failure, request, rule);
      // The request is remembered even when it failed: a timeout was sent,
      // and the status of the request must say so.
      known.set(request.requestId, {
        request,
        failure,
        submission: failure.submission,
        cancelled: previous?.cancelled === true,
        running: false,
      });
      return { ok: false, failure };
    }
    const response = answer(request, rule);
    // The contract: a failure is never an empty success — the fake does not
    // answer with an empty text either.
    if (response.text.trim() === '') {
      const empty = failure(
        'invalid_output',
        'The fake backend answered with an empty response.',
        'submitted',
      );
      known.set(request.requestId, {
        request,
        failure: empty,
        submission: 'submitted',
        cancelled: previous?.cancelled === true,
        running: false,
      });
      return { ok: false, failure: empty };
    }
    known.set(request.requestId, {
      request,
      response,
      submission: 'submitted',
      cancelled: previous?.cancelled === true,
      running: false,
    });
    return { ok: true, value: response };
  };

  return {
    name: 'fake',
    capabilities: FAKE_BACKEND_CAPABILITIES,
    // The answers are canned: a command that a user drives must not offer it.
    testDouble: true,

    ask: run,

    status: async (requestId: string): Promise<BackendStatus> => {
      const entry = known.get(requestId);
      // The backend has no record of the request: it never sent it.
      if (!entry) return { requestId, submission: 'not_submitted' };
      return {
        requestId,
        submission: entry.submission,
        ...(entry.response
          ? {
              text: entry.response.text,
              truncated: entry.response.truncated,
              conversationId: entry.response.conversationId,
            }
          : // A failed request has no answer — but the output it produced
            // before it failed is still there.
            entry.failure?.partialText
            ? { text: entry.failure.partialText }
            : {}),
        cancelled: entry.cancelled,
      };
    },

    resume: async (request: BackendRequest): Promise<BackendOutcome<BackendResponse>> => {
      const entry = known.get(request.requestId);
      if (!entry) {
        return {
          ok: false,
          failure: {
            kind: 'unknown_submission',
            message: `The fake backend does not know the request '${request.requestId}'.`,
            // The backend cannot tell whether the request ran.
            submission: 'unknown',
          },
        };
      }
      // A request that has already answered is not continued: the answer
      // that is recorded stays the answer of the request.
      if (entry.response) return { ok: true, value: entry.response };
      // A running request is not continued: it is still running.
      if (entry.running) {
        return {
          ok: false,
          failure: failure(
            'busy',
            `The request '${request.requestId}' is still running.`,
            // The request reached the model — the backend is busy with it.
            entry.submission,
          ),
        };
      }
      // A cancelled request stays cancelled: it is not continued.
      if (entry.cancelled) {
        return {
          ok: false,
          failure: entry.failure ?? {
            kind: 'cancelled',
            message: 'The request was cancelled.',
            submission: 'submitted',
          },
        };
      }
      // A request that never reached the model cannot be continued either —
      // it has to be sent again.
      if (entry.submission === 'not_submitted') {
        return {
          ok: false,
          failure: failure(
            entry.failure?.kind ?? 'unknown_submission',
            `The request '${request.requestId}' was never submitted — it must be sent again.`,
            'not_submitted',
          ),
        };
      }
      // The prompt of a resume is the prompt of the recorded request: a
      // resume never sends a new prompt. The outcome of the resume is the
      // recovery of the rule, when it has one.
      const rule = ruleFor(entry.request.prompt);
      return run(entry.request, rule?.resume);
    },

    cancel: async (
      requestId: string,
      _options?: { chatgptSession?: string },
    ): Promise<BackendOutcome<{ cancelled: boolean }>> => {
      const entry = known.get(requestId);
      if (!entry) {
        return {
          ok: false,
          failure: {
            kind: 'unknown_submission',
            message: `The fake backend does not know the request '${requestId}'.`,
            submission: 'unknown',
          },
        };
      }
      // A finished request cannot be cancelled — there is nothing running.
      if (!entry.running) return { ok: true, value: { cancelled: false } };
      entry.cancelled = true;
      return { ok: true, value: { cancelled: true } };
    },
  };
}
