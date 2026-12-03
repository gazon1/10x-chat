import { orderPlan } from './findings.js';
import { coverageOf, gateOf, knownProfile, profileCoverage } from './profiles.js';
import { unfinishedSteps } from './stages.js';
import type {
  DecisionKind,
  Finding,
  ReviewContext,
  ReviewImprovement,
  ReviewImprovements,
  ReviewProfileCoverage,
  ReviewRun,
  ReviewVerdict,
  StepOutcome,
} from './types.js';

/**
 * The coverage of a profile nobody can account for.
 *
 * Nothing is known about it: it verifies nothing, it settles nothing and it
 * demands nothing. The wording of the report says so in words — this value
 * only keeps the report from reading a field that is not there.
 */
const UNKNOWN_COVERAGE: ReviewProfileCoverage = {
  roles: [],
  verification: false,
  assessment: false,
  settleEveryFinding: false,
  requiresIssue: false,
};

/**
 * The profile of a run, as its record knows it.
 *
 * A run carries the definitions it used — its coverage, its summary and its
 * hashes — so a profile of the user is read like a built-in one. The name in
 * the record is what counts: the definitions are read only when they are the
 * ones of the named profile. A record of an older version carries neither, and
 * it is read from the built-in map; a name this version does not know is not
 * judged at all.
 */
function profileOfRun(run: ReviewRun): {
  id: string;
  summary: string;
  coverage: Readonly<ReviewProfileCoverage>;
  known: boolean;
} {
  const definition = run.definition;
  // The record names a profile the snapshot does not describe: the two were
  // not written by the same run, and the name is the one that is read.
  if (definition && definition.profileId === run.profile) {
    return {
      id: definition.profileId,
      summary: definition.summary,
      coverage: definition.coverage,
      known: true,
    };
  }
  const known = knownProfile(run.profile);
  if (known === undefined) {
    return { id: run.profile ?? '', summary: '', coverage: UNKNOWN_COVERAGE, known: false };
  }
  return {
    id: known,
    summary: profileCoverage(known),
    coverage: coverageOf(known),
    known: true,
  };
}

/** What the report needs beyond the run itself. */
export interface ReportOptions {
  /** The label of the backend that answered — the provider of the run. */
  backendLabel?: string;
}

/** The result of a step in the wording of the report format. */
const RESULT_OF: Record<StepOutcome['status'], string> = {
  passed: 'PASSED',
  failed: 'FAILED',
  skipped: 'SKIPPED',
  unavailable: 'UNAVAILABLE',
};

/**
 * The result of a step as the report shows it.
 *
 * A step that ran but could not be verified is not a passed check — it says
 * so: the result is `UNAVAILABLE`, and the notes carry the reason. The run
 * itself is not broken by it, so the verdict stays the verdict of the change.
 */
function resultOf(step: StepOutcome): string {
  return step.unverified === true ? 'UNAVAILABLE' : RESULT_OF[step.status];
}

/** The command of a step — what the step did, in the wording of the format. */
function commandOf(step: StepOutcome, run: ReviewRun): string {
  const context = run.context;
  switch (step.id) {
    case 'collect-context':
      return context ? `git diff --name-only ${context.baseSha}...${context.headSha}` : '—';
    case 'build-bundle':
      return 'buildBundle(prompt, changed files)';
    case 'review-correctness':
    case 'review-architecture':
    case 'review-tests':
      return `backend.ask(${step.id.replace('review-', '')})`;
    case 'verify-findings':
      return 'backend.ask(verify)';
    case 'normalize-findings':
      return 'dedupeFindings(findings)';
    case 'check-isolation':
      return 'the conversations of the steps of the run';
    case 'check-requirements':
      return 'gh issue view <number> --json number,url,title,body';
    case 'update-requirements':
      return 'writeSnapshot(requirements)';
    default:
      return '—';
  }
}

/**
 * The text of a reviewer, without the characters that drive a terminal.
 *
 * A reviewer is an untrusted source: its text may hold an ANSI escape
 * sequence, and a report that prints it moves the cursor of the reader and
 * hides the text behind it.
 */
function plain(value: string): string {
  const characters = [...value];
  const kept: string[] = [];
  let index = 0;
  while (index < characters.length) {
    const character = characters[index];
    const code = character.codePointAt(0) ?? 0;
    if (code === 0x1b) {
      index = endOfSequence(characters, index + 1);
      continue;
    }
    // A control character, a line break and a tab excepted. The C1 range is
    // a control range too: its CSI and OSC introducers drive a terminal as
    // well.
    if (
      (code < 0x20 && code !== 0x0a && code !== 0x09) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      kept.push(' ');
      index += 1;
      continue;
    }
    kept.push(character);
    index += 1;
  }
  return kept.join('');
}

/**
 * The place where a control sequence ends — the character after it.
 *
 * A sequence is either a CSI (`ESC [ … final`) or an OSC (`ESC ] … BEL`).
 * Both are dropped as a whole: the text behind them is the text of the
 * reviewer, not a command of a terminal.
 */
function endOfSequence(characters: string[], start: number): number {
  const introducer = characters[start];
  if (introducer === '[') {
    let cursor = start + 1;
    while (cursor < characters.length) {
      const code = characters[cursor].codePointAt(0) ?? 0;
      if (code >= 0x40 && code <= 0x7e) return cursor + 1;
      cursor += 1;
    }
    return cursor;
  }
  if (introducer === ']') {
    let cursor = start + 1;
    while (cursor < characters.length) {
      const code = characters[cursor].codePointAt(0) ?? 0;
      if (code === 0x07) return cursor + 1;
      if (code === 0x1b && characters[cursor + 1] === '\\') return cursor + 2;
      cursor += 1;
    }
    return cursor;
  }
  return start + 1;
}

/**
 * The text of a reviewer, without the markup of HTML.
 *
 * A reviewer is an untrusted source: the text of a finding may hold a tag,
 * and a report that is opened in a viewer that renders HTML shows the tag —
 * the markup of the reviewer becomes the markup of the report.
 */
function html(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The text of an untrusted source, as literal text of a Markdown report.
 *
 * A reviewer is an untrusted source: its text may hold the markup of
 * Markdown, and a report that is opened in a viewer renders it — a link or an
 * image of the reviewer becomes a link or an image of the report, and a line
 * break of the reviewer becomes a line of the report. A bare URL is a link
 * of the report as well, and the scheme of it is escaped for the same
 * reason: the link of a reviewer never becomes a link of the report.
 */
function literal(value: string): string {
  return html(plain(value))
    .replace(/([\\`*_[\]!|~])/g, '\\$1')
    .replace(/\b(https?|ftp|mailto):/gi, '$1\\:')
    .replace(/\b(www)\./gi, '$1\\.')
    .replace(/\r?\n/g, ' ')
    .trim();
}

/** A cell of a table — a pipe or a newline would break the table. */
function cell(value: string): string {
  // A backslash is escaped before a pipe: the escape of a pipe in a table
  // eats the backslash in front of it, and a name of a path has backslashes.
  return literal(value);
}

/**
 * The scope of the review — the files the change touches, by name.
 *
 * The format of the repository asks for the changed files of the scope, and a
 * reader of the report has to know what was judged: a count alone says that
 * something was reviewed, the names say what. The list is capped — a change of
 * a thousand files does not become a report of a thousand lines — and the rest
 * is counted.
 */
function scopeOf(context: ReviewContext | undefined): string {
  if (!context) return 'unknown — the context could not be collected';
  const files = context.changedFiles;
  if (files.length === 0) return 'no changed file — the change is empty';
  const shown = files.slice(0, 20).map((file) => literal(file));
  const rest = files.length - shown.length;
  const list = rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
  return `${files.length} changed file(s): ${list} — the diff and the changed files of the bundle`;
}

/**
 * The location of a finding — the file and the line, as it is.
 *
 * A name of a file may hold a pipe, a backtick or a backslash, and the table
 * of the report splits on a pipe: the location is written as inline HTML,
 * where a pipe is an entity and a backtick is an ordinary character, so the
 * name is shown exactly as it is.
 */
function locationOf(finding: Finding): string {
  if (!finding.file) return '—';
  const location = plain(`${finding.file}${finding.line ? `:${finding.line}` : ''}`)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\|/g, '&#124;')
    .replace(/\r?\n/g, ' ');
  return `<code>${location}</code>`;
}

/** A duration in the report, in milliseconds — never a fraction of one. */
function ms(value: number): string {
  return `${Math.max(0, Math.round(value))} ms`;
}

/**
 * The latency of the run — where its wall clock went.
 *
 * A section of its own and not a column of the *Checks* table: the format of
 * the shared report is the one of `skills/10x-chat/workflows/report-format.md`,
 * and a new metadata is additive to it. The queue wait is kept apart from the
 * execution time, because a stage that waited for the backend to be free says
 * nothing about the speed of the provider. A run of an older version has no
 * timings, and the section says so instead of failing.
 */
function timingSection(run: ReviewRun): string[] {
  const timed = run.steps.filter((step) => step.durationMs !== undefined);
  if (timed.length === 0) return [];
  // The assessment is not a step, but its request costs time: the total is the
  // time of the whole review, so the rows of the table add up to it.
  const assessment = run.improvements;
  const total =
    timed.reduce((sum, step) => sum + (step.durationMs ?? 0), 0) + (assessment?.durationMs ?? 0);
  const queued =
    timed.reduce((sum, step) => sum + (step.queueWaitMs ?? 0), 0) + (assessment?.queueWaitMs ?? 0);
  const backend = run.backend;

  const lines: string[] = ['## Timing'];
  lines.push(
    `- Total: ${ms(total)}` +
      (queued > 0 ? `, of which ${ms(queued)} waited for the backend to be free` : '') +
      (backend
        ? ` — backend ${literal(backend.name)}${backend.provider ? ` (${literal(backend.provider)})` : ''}${backend.model ? `, model ${literal(backend.model)}` : ''}`
        : ''),
  );
  lines.push('');
  lines.push('| Stage | Duration | Queue wait | Execution | Active slots | Result |');
  lines.push('|---|---|---|---|---|---|');
  for (const step of timed) {
    const wait = step.queueWaitMs;
    const slots = step.activeSlots;
    lines.push(
      `| ${step.id} | ${ms(step.durationMs ?? 0)} | ${wait !== undefined ? ms(wait) : '—'} | ${
        wait !== undefined ? ms((step.durationMs ?? 0) - wait) : '—'
      } | ${slots !== undefined ? String(slots) : '—'} | ${resultOf(step)}${
        step.failureKind ? ` (${literal(step.failureKind)})` : ''
      } |`,
    );
  }
  // The advisory assessment is not a step and never gates the verdict, but it
  // is a request to the backend: a run whose time is not accounted for reads
  // as a slow review.
  if (assessment?.durationMs !== undefined) {
    const wait = assessment.queueWaitMs;
    const slots = assessment.activeSlots;
    lines.push(
      `| advisory assessment | ${ms(assessment.durationMs)} | ${wait !== undefined ? ms(wait) : '—'} | ${
        wait !== undefined ? ms(assessment.durationMs - wait) : '—'
      } | ${slots !== undefined ? String(slots) : '—'} | ${assessment.status.toUpperCase()} (not a step) |`,
    );
  }
  lines.push('');
  return lines;
}

/** The status of a finding in the wording of the report format. */
function statusOf(finding: Finding): string {
  switch (finding.verification) {
    case 'confirmed':
      return 'Open';
    case 'rejected':
      return 'Rejected';
    default:
      return 'Unverified';
  }
}

/** The label of a kind of decision — what kind of attention it needs. */
const KIND_LABEL: Record<DecisionKind, string> = {
  behavior_change: 'behavior change',
  intended: 'intended decision',
  implicit: 'implicit decision',
  assumption: 'unverified assumption',
};

/**
 * The implicit decisions of the run.
 *
 * A decision is the reading of the reviewers, not a verified fact: the report
 * says so, and the defects stay in the findings above. A decision that a
 * human has to confirm is the one the report puts first — it is the one that
 * waits for a person.
 */
function decisionsSection(run: ReviewRun): string[] {
  const lines: string[] = ['## Implicit decisions and trade-offs'];
  lines.push(
    'The reading of the reviewers: what the change decided where the requirements said nothing. A decision is not a defect — the proven defects are in the findings above.',
  );
  // A run of an older version has no decisions: the section says so instead of
  // failing.
  const decisions = [...(run.decisions ?? [])].sort(
    (a, b) => Number(b.needsHuman) - Number(a.needsHuman),
  );
  // The audit belongs to every role: a role that did not finish leaves the
  // audit unfinished, whatever the other roles reported. A role the profile
  // does not run is its coverage and not an unfinished audit.
  const unfinished = run.steps.filter(
    (candidate) =>
      candidate.id.startsWith('review-') &&
      candidate.status !== 'passed' &&
      candidate.omittedByProfile !== true,
  );
  if (decisions.length === 0) {
    lines.push(
      unfinished.length > 0
        ? `- The audit is incomplete — ${unfinished.map((step) => `${step.id} (${step.status})`).join(', ')}.`
        : '- None reported — the reviewers named no decision of consequence (a trivial change may skip the audit).',
    );
    return lines;
  }
  if (unfinished.length > 0) {
    lines.push(
      `- The audit is incomplete — ${unfinished.map((step) => `${step.id} (${step.status})`).join(', ')}.`,
    );
  }
  decisions.forEach((decision, index) => {
    lines.push('');
    lines.push(
      `${index + 1}. **${literal(decision.decision)}** — ${KIND_LABEL[decision.kind]}` +
        ` (${decision.reportedBy.join(', ')})`,
    );
    for (const [label, value] of [
      ['Previous behavior or alternative', decision.previous],
      ['Evidence and rationale', decision.rationale],
      ['Consequence', decision.consequence],
      ['Failure scenario or unresolved risk', decision.risk],
    ] as const) {
      lines.push(`   - ${label}: ${literal(value)}`);
    }
    lines.push(`   - Human confirmation: ${decision.needsHuman ? 'needed' : 'not needed'}`);
  });
  return lines;
}

/**
 * The findings a role reported.
 *
 * The role is named even when its step failed: a reviewer that lost one entry
 * still reported the others, and the report must not hide them.
 */
function findingsOfRole(run: ReviewRun, role: string): Finding[] {
  return run.findings.filter((finding) => finding.reportedBy.includes(role as never));
}

/**
 * The verdict of the run.
 *
 * A grave finding asks for changes — and so does a grave finding that nobody
 * settled: an unverified `BLOCKING` or `MAJOR` is a hypothesis that may be the
 * defect that matters, and a review does not approve on the strength of a
 * guess. Only a rejected finding is settled and harmless. So does a review
 * that did not finish: a run whose reviewers all failed has found nothing, and
 * nothing is not an approval.
 *
 * The profile raises the gate: `deep` and `critical` refuse an unverified
 * finding of any severity, and a profile that does not verify the findings
 * cannot approve a change at all. The stages a profile omits are its coverage
 * and not unfinished work: the coverage decides what the run may approve, and
 * a stage the profile skipped on purpose does not block the verdict.
 */
export function verdictOf(run: ReviewRun): { verdict: ReviewVerdict; reason: string } {
  // A record whose profile this version cannot read is not judged at all. The
  // gate of `standard` is the strictest this version knows, but the recorded
  // run may have used a weaker one: evaluating its findings under a gate that
  // was never applied would return an approval nobody can establish. An
  // absent profile is not this case — it is a record of the full review,
  // written before the profiles existed, and it is read as `standard`.
  const profile = profileOfRun(run);
  if (!profile.known) {
    return {
      verdict: 'REQUEST CHANGES',
      reason: `the run names the profile "${run.profile}", which this version does not know — its coverage and its gate cannot be established, so it is not approved.`,
    };
  }
  const coverage = profile.coverage;
  // The gate of the verdict is the semantics of the application, mapped from
  // the coverage of the profile: what a profile may approve and what it
  // refuses is decided here, never by the instructions of a stage.
  const gate = gateOf(coverage);
  // A profile that demands the requirements cannot judge a change without
  // them: the gate itself is the refusal, so a caller of the library cannot
  // get an approval out of a critical run that never read an Issue.
  if (gate.requiresIssue && !run.context?.requirements) {
    return {
      verdict: 'REQUEST CHANGES',
      reason: `the ${profile.id} profile judges the change against the Issue that governs it — this run has no Issue.`,
    };
  }
  const unsettled = run.findings.filter((finding) => finding.verification === 'unverified');
  // The gate of `standard` is the severity; a stricter profile also refuses a
  // finding that nobody settled, whatever its severity. A confirmed MINOR is
  // settled, and `deep` does not turn it into a blocking defect.
  const blocking = run.findings.filter(
    (finding) =>
      finding.verification !== 'rejected' &&
      (finding.severity === 'BLOCKING' ||
        finding.severity === 'MAJOR' ||
        (gate.settleEveryFinding && finding.verification === 'unverified')),
  );
  if (blocking.length > 0) {
    const grave = blocking.filter((finding) => finding.verification !== 'confirmed').length;
    return {
      verdict: 'REQUEST CHANGES',
      reason:
        `${blocking.length} finding(s) at or above the gate of the ${profile.id} profile` +
        (grave > 0 ? `, ${grave} of them not settled` : '') +
        '.',
    };
  }
  const incomplete = unfinishedSteps(run.steps);
  if (incomplete.length > 0) {
    return {
      verdict: 'REQUEST CHANGES',
      reason: `the review is incomplete: ${incomplete.map((step) => step.id).join(', ')} did not pass.`,
    };
  }
  // A profile that does not verify the findings may not approve a change, even
  // when every step that ran passed: its findings are hypotheses that nobody
  // settled. The rule belongs to the application, so a definition of the
  // catalog cannot widen it.
  if (!gate.mayApprove) {
    return {
      verdict: 'REQUEST CHANGES',
      reason: `the ${profile.id} profile does not verify the findings, so it cannot approve a change.`,
    };
  }
  const confirmed = run.findings.filter((finding) => finding.verification === 'confirmed').length;
  return {
    verdict: 'APPROVE',
    reason:
      `No confirmed finding of the severity BLOCKING or MAJOR` +
      (confirmed > 0 ? `, ${confirmed} confirmed finding(s) below the gate` : '') +
      (unsettled.length > 0 ? `, ${unsettled.length} unverified finding(s) below` : '') +
      '.',
  };
}

/**
 * The provenance of a run — the definitions it used.
 *
 * The report names the profile, the prompts and their hashes, and not their
 * text: a reader has to know which definitions produced the findings, and the
 * text of every prompt is in the snapshot of the run.
 */
function provenanceSection(run: ReviewRun): string[] {
  const definition = run.definition;
  if (!definition) return [];
  const lines: string[] = ['## Provenance'];
  lines.push(
    `- Definitions: ${definition.profileId} (${layerOf(definition)}) — schema version ${definition.version} — sha256 ${definition.profileHash.slice(0, 12)}`,
  );
  lines.push(`- Pipeline: sha256 ${definition.hash.slice(0, 12)}`);
  lines.push(...projectLine(definition));
  if (definition.prompts.length === 0) {
    lines.push('- Prompts: none');
  } else {
    lines.push('- Prompts:');
    for (const prompt of definition.prompts) {
      lines.push(
        `  - ${prompt.id} (${prompt.stage}, ${prompt.layer ?? (prompt.builtin ? 'built-in' : 'user')}) — sha256 ${prompt.hash.slice(0, 12)}`,
      );
    }
  }
  lines.push(
    definition.persisted
      ? '- The snapshot of the configuration is stored with the run — the exact prompts and stages of this review.'
      : `- The snapshot of the configuration could not be stored: ${literal(definition.error ?? 'unknown reason')} — this review cannot be reproduced from its record.`,
  );
  lines.push('');
  return lines;
}

/**
 * The layer of the repository — as the report says it.
 *
 * A run that read the definitions of a repository says so, says where they
 * came from and says what they were not allowed to replace: a reader of the
 * report must know whether the change under review could have changed the
 * review itself. A run that did not read them says that too.
 */
function projectLine(definition: NonNullable<ReviewRun['definition']>): string[] {
  const project = definition.project;
  if (!project) {
    return [
      '- Project configuration: not enabled — the definitions of the repository were not read',
    ];
  }
  const lines = [`- Project configuration: enabled — ${project.root}`];
  // The additions are printed per kind: a profile and a prompt live in two
  // namespaces, and a repository may add both of the same id — a list of bare
  // ids cannot say which is which.
  const profiles = project.added.filter((addition) => addition.kind === 'profiles');
  const prompts = project.added.filter((addition) => addition.kind === 'prompts');
  if (profiles.length > 0) {
    lines.push(`  - It added profiles: ${profiles.map((addition) => addition.id).join(', ')}`);
  }
  if (prompts.length > 0) {
    lines.push(`  - It added prompts: ${prompts.map((addition) => addition.id).join(', ')}`);
  }
  if (project.added.length === 0) {
    lines.push('  - It added no definition');
  }
  if (project.refused.length > 0) {
    lines.push(
      `  - It was not allowed to add: ${project.refused
        .map((refusal) => `${refusal.id} (${refusal.kind}) — ${refusal.reason}`)
        .join('; ')}`,
    );
  }
  return lines;
}

/**
 * The layer a definition was read in.
 *
 * A record of an older version carries no layer, and it is read as the layer
 * its `builtin` flag names: a definition that is not a packaged one is a
 * definition of the home.
 */
function layerOf(definition: ReviewRun['definition']): string {
  if (!definition) return 'unknown';
  return definition.layer ?? (definition.builtin ? 'built-in' : 'user');
}

/**
 * The report of a run, in the format of the repository.
 *
 * The shape is the one of `skills/10x-chat/workflows/report-format.md`: the
 * same headings, the same tables, the same states. A reader of the old report
 * reads this one without a translation.
 */
export function renderReviewReport(run: ReviewRun, options: ReportOptions = {}): string {
  const context = run.context;
  const subject =
    context?.title ??
    (context?.pr ? `pull request #${context.pr}` : (context?.headRef ?? 'change'));
  const target = context?.pr
    ? `pull request #${context.pr}${context.prUrl ? ` — ${context.prUrl}` : ''}`
    : `branch ${context?.headRef ?? 'HEAD'}${context ? ` (${context.headSha.slice(0, 7)})` : ''}`;
  const provider = options.backendLabel ?? 'backend';
  // The recorded verdict is the verdict of a run whose gate is known. A record
  // whose profile this version cannot read is the one case where it cannot be
  // trusted: the report shows that it is not approved, and it must not then
  // print the APPROVE that the run recorded for itself.
  const profile = profileOfRun(run);
  const recomputed = profile.known ? undefined : verdictOf(run);
  const verdict = recomputed?.verdict ?? run.verdict;
  const reason = recomputed?.reason ?? run.verdictReason;

  const lines: string[] = [];
  lines.push(`# PR review — ${literal(subject)}`);
  lines.push('');
  lines.push(`- Repository: ${literal(context?.repository ?? 'unknown')}`);
  lines.push(`- Target: ${literal(target)}`);
  lines.push(
    context
      ? `- Base → Head: ${literal(context.baseRef)} (${context.baseSha}) → ${literal(context.headRef)} (${context.headSha})`
      : '- Base → Head: unknown — the context could not be collected',
  );
  lines.push(`- Reviewed at: ${run.finishedAt}`);
  // The profile is a fact of the report, not a footnote: a reader has to know
  // what the verdict is worth, and an omitted stage is named with it.
  const known = profile.known;
  const coverage = profile.coverage;
  // A run of another version may name a profile this one cannot read. It is
  // not dressed up as `standard` — nor as any profile of this version — so a
  // reader is never told the coverage of a review nobody can account for.
  lines.push(
    known
      ? `- Profile: ${profile.id} — ${profile.summary}`
      : `- Profile: ${literal(run.profile ?? '(none)')} — unknown to this version: its coverage and its gate cannot be established, so the run is not approved. The steps, the findings and the timings below are reported as they were recorded.`,
  );
  // The version of the requirements: the Issue the reviewers judged, and the
  // version of it they judged.
  const requirements = context?.requirements;
  if (requirements) {
    const state =
      requirements.status === 'initial'
        ? 'the first version the pipeline has seen'
        : requirements.status === 'unchanged'
          ? 'unchanged since the last completed review'
          : `changed since the last completed review (was: ${requirements.previousTitle ?? 'unknown'})`;
    lines.push(
      `- Requirements: issue #${requirements.number} of ${literal(requirements.repository)} — ${literal(requirements.title)} — version ${requirements.hash.slice(0, 12)} (${state})`,
    );
  }
  lines.push(`- Scope: ${scopeOf(context)}`);
  lines.push('');
  lines.push('## Verdict');
  lines.push(`${verdict} — ${reason}`);
  // A check that could not be carried out does not break the run, but a reader
  // of the verdict must see it: the verdict is about the change, and the
  // isolation of the stages was not observed.
  for (const step of run.steps) {
    if (step.unverified !== true) continue;
    lines.push('');
    lines.push(
      `> Note: the check \`${step.id}\` could not be carried out — ${step.detail ?? 'the reason is not recorded'}. The verdict above does not claim that this check passed.`,
    );
  }
  lines.push('');

  lines.push(...provenanceSection(run));

  lines.push('## Checks');
  lines.push('| Check | Command | Result | Notes |');
  lines.push('|---|---|---|---|');
  for (const step of run.steps) {
    if (step.id === 'render-report') continue;
    lines.push(
      `| ${step.id} | \`${cell(commandOf(step, run))}\` | ${resultOf(step)} | ${cell(step.detail ?? '')} |`,
    );
  }
  lines.push('');

  lines.push(...timingSection(run));

  lines.push('## Findings');
  lines.push('| # | Severity | Location | Problem | Impact | Evidence | Status |');
  lines.push('|---|---|---|---|---|---|---|');
  if (run.findings.length === 0) {
    // "Survived the verification" is a claim about work that ran. A profile
    // that skips the verification found nothing to argue with, and the table
    // says that instead of borrowing the wording of a full review — and a
    // record whose profile this version cannot read establishes nothing at
    // all, so it does not borrow the wording either.
    lines.push(
      !known
        ? '| — | — | — | No finding was recorded, and this version cannot establish whether the run verified any. | — | — | — |'
        : coverage.verification
          ? '| — | — | — | No finding survived the verification. | — | — | — |'
          : `| — | — | — | No finding was reported, and the ${profile.id} profile does not verify findings. | — | — | — |`,
    );
  } else {
    run.findings.forEach((finding, index) => {
      lines.push(
        `| ${index + 1} | ${finding.severity} | ${locationOf(finding)} | ${cell(finding.problem)} | ${cell(finding.impact)} | ${cell(finding.evidence.join(' '))} | ${statusOf(finding)} |`,
      );
    });
  }
  lines.push('');

  lines.push(...decisionsSection(run));
  lines.push('');

  lines.push('## Acceptance criteria');
  lines.push('| Criterion | Status | Evidence |');
  lines.push('|---|---|---|');
  lines.push(
    requirements
      ? `| The acceptance criteria of the issue #${requirements.number} (version ${requirements.hash.slice(0, 12)}) | UNVERIFIED | The reviewers judged the change against the complete description of the Issue — the pipeline does not check the criteria one by one. |`
      : "| The acceptance criteria of the change | UNVERIFIED | The pipeline does not know them — they are the caller's. |",
  );
  lines.push('');

  lines.push('## Not verified');
  const notVerified = run.findings.filter((finding) => finding.verification === 'unverified');
  for (const finding of notVerified) {
    lines.push(
      `- ${literal(finding.title)} — ${literal(finding.verificationNote ?? 'the verification did not settle it')}`,
    );
  }
  for (const step of run.steps) {
    if (step.status === 'failed' || step.status === 'skipped') {
      lines.push(`- ${step.id} — ${literal(step.detail ?? step.status)}`);
    }
  }
  if (
    notVerified.length === 0 &&
    run.steps.every((s) => s.status !== 'failed' && s.status !== 'skipped')
  ) {
    lines.push('- Nothing — every step of the pipeline ran and every finding was settled.');
  }
  lines.push('');

  lines.push('## Reviewers');
  lines.push('| Role | Provider | Verdict | Notes |');
  lines.push('|---|---|---|---|');
  const roles: [string, string][] = [
    ['Correctness / security', 'correctness'],
    ['Architecture / scope', 'architecture'],
    ['Tests / verification', 'tests'],
  ];
  for (const [label, role] of roles) {
    const step = run.steps.find((candidate) => candidate.id === `review-${role}`);
    const findings = findingsOfRole(run, role);
    const verdictText =
      step?.status === 'failed'
        ? 'FAILED'
        : step?.status === 'skipped'
          ? 'SKIPPED'
          : findings.length > 0
            ? `${findings.length} finding(s)`
            : 'no findings';
    lines.push(`| ${label} | ${provider} | ${verdictText} | ${cell(step?.detail ?? '')} |`);
  }
  lines.push('');

  lines.push('## Remaining risks');
  // Every finding that is still standing is a risk: a confirmed MAJOR is
  // open even though it is settled, and a rejected one is no risk at all.
  const risks = run.findings.filter((finding) => finding.verification !== 'rejected');
  if (risks.length === 0) {
    // "Settled" is a claim about work that ran: a profile that omits the
    // verification did not settle anything, and the section says what it did.
    lines.push(
      !known || !coverage.verification
        ? `- Unknown — ${!known ? 'this version cannot establish whether the run verified its findings' : 'this profile does not verify findings, so nothing was settled'}. Unjudged: ${run.steps
            .filter((step) => step.status === 'skipped')
            .map((step) => step.id)
            .join(', ')}.`
        : '- None — every finding was settled and none of them blocks the change.',
    );
  } else {
    for (const finding of risks) {
      lines.push(
        `- ${literal(finding.title)} — ${finding.verification === 'unverified' ? 'not verified' : 'a confirmed defect'} (${finding.severity})`,
      );
    }
  }
  lines.push('');

  lines.push(...improvementsSection(run.improvements));

  return lines.join('\n');
}

/**
 * The remediation plan of the advisory assessment.
 *
 * The plan is advisory: it never changes the verdict of the review. It is
 * rendered as a list of items — every item written like an issue: the scope,
 * the acceptance criteria and the non-goals — because a plan that a team
 * executes in one pass has to say what each item does and does not do.
 */
function improvementsSection(improvements: ReviewImprovements | undefined): string[] {
  if (!improvements) return [];
  const lines: string[] = ['## Remediation plan'];
  if (improvements.status === 'completed' || improvements.status === 'incomplete') {
    lines.push('The plan below is advisory: it does not change the verdict of the review.');
    lines.push('');
    if (improvements.detail) {
      // The status of a plan that was only partly read is said above the plan:
      // the reader knows that the items they do not see were not judged.
      lines.push(`Assessment: ${improvements.status} — ${literal(improvements.detail)}.`);
      lines.push('');
    }
    const ordered = orderedPlan(improvements.recommendations);
    // The items of the plan, by their id — the dependencies are named by the
    // id, and the reader reads the title and the priority.
    const items = new Map(ordered.map((item) => [item.id, item]));
    let number = 0;
    if (ordered.length === 0) {
      lines.push('No follow-up work was proposed.');
    } else {
      // One list, in the order of the dependencies: a plan that is split into
      // a required group and an optional group loses the order — an item that
      // waits for another one would be printed before the item it waits for.
      // The priority stays with the item, where the reader looks for it.
      const required = ordered.filter((item) => item.priority === 'REQUIRED').length;
      lines.push('### The items of the plan');
      lines.push('');
      lines.push(
        `The items are in the order of their dependencies — an item that another one waits for comes first. ${required} of the ${ordered.length} items are required work (the fix of a confirmed finding); the other ${ordered.length - required} are optional.`,
      );
      lines.push('');
      for (const recommendation of ordered) {
        number += 1;
        lines.push(...planItem(number, recommendation, items));
      }
    }
    // The rejected ideas are rendered even when the plan itself is empty: the
    // ideas that were considered and left out are part of the assessment.
    if (improvements.rejected && improvements.rejected.length > 0) {
      lines.push('### Rejected and deferred ideas');
      lines.push('');
      for (const idea of improvements.rejected) {
        lines.push(`- ${literal(idea.title)} — ${literal(idea.reason)}`);
      }
      lines.push('');
    }
    if (ordered.length > 0) {
      lines.push(
        'If you want to turn any of these into follow-up work, say which ones — no issue is created without your explicit approval.',
      );
    }
  } else {
    const state = improvements.status === 'failed' ? 'failed' : 'was unavailable';
    lines.push(
      `The advisory assessment ${state}${improvements.detail ? `: ${literal(improvements.detail)}` : ''}.`,
    );
    lines.push('');
    lines.push('No remediation plan was produced. The review verdict is unchanged.');
  }
  lines.push('');
  return lines;
}

/**
 * One item of the plan, written like an issue.
 *
 * The kind of the item is the category of the work — a fix, a refactoring,
 * the adoption of an existing solution, a test or a documentation — and the
 * priority says how urgent it is. They are two facts, and the item carries
 * both.
 *
 * The dependencies are named by their id, and the title of the item they wait
 * for is shown beside it: the id is the key of the plan and the title is the
 * text a reader reads. The priority of the dependency is shown as well — a
 * required item that waits for optional work says so instead of leaving the
 * reader to find it.
 */
function planItem(
  number: number,
  recommendation: ReviewImprovement,
  items: ReadonlyMap<string, ReviewImprovement>,
): string[] {
  const lines: string[] = [];
  const kind = recommendation.kind ? `[${recommendation.kind}] ` : '';
  lines.push(`#### ${number}. ${kind}${literal(recommendation.title)}`);
  lines.push('');
  lines.push(`- Id: ${literal(recommendation.id)}`);
  lines.push(`- Scope: ${literal(recommendation.scope)}`);
  if (recommendation.acceptanceCriteria && recommendation.acceptanceCriteria.length > 0) {
    lines.push(
      `- Acceptance criteria: ${recommendation.acceptanceCriteria.map(literal).join('; ')}`,
    );
  }
  if (recommendation.nonGoals && recommendation.nonGoals.length > 0) {
    lines.push(`- Non-goals: ${recommendation.nonGoals.map(literal).join('; ')}`);
  }
  if (recommendation.dependsOn && recommendation.dependsOn.length > 0) {
    lines.push(
      `- Depends on: ${recommendation.dependsOn
        .map((id) => {
          const dependency = items.get(id);
          const title = dependency ? literal(dependency.title) : '(an item of the plan)';
          const priority = dependency
            ? dependency.priority === 'REQUIRED'
              ? 'required'
              : 'optional'
            : 'unknown';
          return `${literal(id)} — ${title} (${priority})`;
        })
        .join('; ')}`,
    );
  }
  if (recommendation.findingIds && recommendation.findingIds.length > 0) {
    lines.push(`- Fixes: ${recommendation.findingIds.map(literal).join('; ')}`);
  }
  lines.push(`- Rationale: ${literal(recommendation.rationale)}`);
  lines.push(`- Evidence: ${recommendation.evidence.map(literal).join('; ')}`);
  lines.push(`- Benefit: ${literal(recommendation.benefit)}`);
  lines.push(`- Priority: ${recommendation.priority}`);
  if (recommendation.existingSolution) {
    lines.push(`- Existing solution: ${literal(recommendation.existingSolution)}`);
  }
  lines.push(`- Separate Issue/PR: ${recommendation.separateWork ? 'Yes' : 'No'}`);
  lines.push('');
  return lines;
}

/**
 * The order of the plan.
 *
 * The dependencies decide it: an item comes after the items it depends on.
 * The order of the answer is only the tie-breaker between the items that wait
 * for nothing of each other.
 */
function orderedPlan(recommendations: ReviewImprovement[]): ReviewImprovement[] {
  return orderPlan(recommendations);
}
