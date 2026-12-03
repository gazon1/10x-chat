/**
 * The JSON payloads of a free-form answer.
 *
 * A text parser reads what a model wrote as prose: the payload is fenced, or
 * it sits in a sentence, or the sentence carries brackets of its own before
 * it. This module finds the payloads, tells a fenced one from a bare one and
 * marks the one the prose introduces as an example of the format — the
 * answer of a reviewer is the payload that is not an example.
 */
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
 * How many broken delimiters of an answer are tolerated.
 *
 * The delimiters of a payload that was read are its own — only the ones that
 * carry no JSON at all are counted, and they are the ones of the prose.
 */
export const MAX_JSON_CANDIDATES = 50;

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
