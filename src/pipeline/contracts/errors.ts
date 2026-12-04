/**
 * The diagnostics of a refused answer.
 *
 * Zod answers with an issue per field and, for a union, with one issue per
 * branch. These functions turn that into the notes a reader can act on: the
 * branch that fits the value best, the entry of a list the issue belongs to,
 * and the word the answer wrote where the schema knows a closed set.
 */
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
