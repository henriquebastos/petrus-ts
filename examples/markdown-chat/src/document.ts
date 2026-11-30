/**
 * The chat document: a Markdown text in which the user writes messages and the host puts each reply of the
 * assistant in a block. Only this module reads and writes the format. `BlockNumber` of `net.ts` repeats one
 * fact of it, the 15 digits of a number.
 *
 * A block is a start line `<!-- petrus:assistant N -->`, the lines of the answer and an end line
 * `<!-- petrus:end N -->`, with N a positive integer of at most 15 digits, so that N and N + 1 are exact numbers.
 * A marker is a whole line; white space may follow it.
 * A start line opens a block when the next marker line with its number is an end line. Every other marker line
 * outside a block is user text. Blocks do not nest: a marker line inside a block is part of that block.
 */

/** A reply of the assistant to put in the document. */
export type Reply = {
	/** The number of the block, from `nextReplyNumber`. */
	readonly n: number;
	/** The message that the reply answers, as `tail` gave it. */
	readonly question: string;
	readonly answer: string;
};

type MarkerKind = "assistant" | "end";

type Block = {
	readonly n: number;
	/** The index of the block's end line. */
	readonly lastLine: number;
};

const markerEnd = " -->";

function markerStart(kind: MarkerKind): string {
	return `<!-- petrus:${kind} `;
}

function markerLine(kind: MarkerKind, n: number): string {
	return markerStart(kind) + String(n) + markerEnd;
}

/** The number of a marker line of this kind; `undefined` for any other line. */
function markerNumber(line: string, kind: MarkerKind): number | undefined {
	const marker = line.trimEnd();
	const start = markerStart(kind);
	const digits = marker.slice(start.length, -markerEnd.length);
	const wellFormed = marker.startsWith(start) && marker.endsWith(markerEnd) && /^[1-9]\d{0,14}$/.test(digits);
	return wellFormed ? Number(digits) : undefined;
}

function isMarker(line: string): boolean {
	return markerNumber(line, "assistant") !== undefined || markerNumber(line, "end") !== undefined;
}

/**
 * The block that the start line at `index` opens, or `undefined` when that line is user text: no end line with
 * its number follows, or another start line with its number comes first.
 */
function blockFrom(lines: readonly string[], index: number, n: number): Block | undefined {
	const later = lines.slice(index + 1);
	const end = later.findIndex((line) => markerNumber(line, "end") === n);
	if (end === -1) {
		return undefined;
	}
	const startsAgain = later.slice(0, end).some((line) => markerNumber(line, "assistant") === n);
	return startsAgain ? undefined : { n, lastLine: index + 1 + end };
}

function blockAt(lines: readonly string[], index: number, line: string): Block | undefined {
	const n = markerNumber(line, "assistant");
	return n === undefined ? undefined : blockFrom(lines, index, n);
}

/** The blocks of the document, first to last. */
function blocks(lines: readonly string[]): readonly Block[] {
	const found: Block[] = [];
	let afterLastBlock = 0;
	for (const [index, line] of lines.entries()) {
		const block = index < afterLastBlock ? undefined : blockAt(lines, index, line);
		if (block !== undefined) {
			found.push(block);
			afterLastBlock = block.lastLine + 1;
		}
	}
	return found;
}

/** The offset of the first character after the last block; 0 when there is no block. */
function tailStart(text: string): number {
	const lines = text.split("\n");
	const last = blocks(lines).at(-1);
	if (last === undefined) {
		return 0;
	}
	const withLineEnd = lines.slice(0, last.lastLine + 1).join("\n").length + 1;
	return Math.min(withLineEnd, text.length);
}

/**
 * Where a reply to `question` goes. While the question still starts the tail and its last line holds nothing
 * else, that is right after the question, so text written below it stays the tail. Otherwise it is the start of
 * the tail, so the whole changed tail stays below the block and is the next message.
 */
function insertionPoint(text: string, question: string): number {
	const start = tailStart(text);
	// `tail` trims, so a question that is still there starts at the first character of the tail that is not white space.
	const tailTextStart = text.length - text.slice(start).trimStart().length;
	const questionEnd = tailTextStart + question.length;
	const restOfQuestionLineIsBlank = /^(?:[ \t]*\r?\n|\s*$)/.test(text.slice(questionEnd));
	const questionStillStartsTail = text.startsWith(question, tailTextStart) && restOfQuestionLineIsBlank;
	return questionStillStartsTail ? questionEnd : start;
}

function lineEnds(whiteSpace: string): number {
	return whiteSpace.split("\n").length - 1;
}

/** The line ends to add so that the block starts on a new line, after a blank line when text stands before it. */
function gapBefore(before: string): string {
	const text = before.trimEnd();
	const wanted = text === "" ? 0 : 2;
	const atLineStart = before === "" || before.endsWith("\n");
	return "\n".repeat(Math.max(atLineStart ? 0 : 1, wanted - lineEnds(before.slice(text.length))));
}

/** The line ends to add so that the end line is whole and a blank line follows the block. */
function gapAfter(after: string): string {
	const whiteSpace = after.slice(0, after.length - after.trimStart().length);
	return "\n".repeat(Math.max(0, 2 - lineEnds(whiteSpace)));
}

/** The lines of the block. An answer line that is a marker gets a backslash, so it cannot end or open a block. */
function blockText({ n, answer }: Reply): string {
	const lines = answer.split("\n").map((line) => (isMarker(line) ? `\\${line}` : line));
	return [markerLine("assistant", n), ...lines, markerLine("end", n)].join("\n");
}

/** The next message of the user: the text after the last block, trimmed. An empty string means there is none. */
export function tail(text: string): string {
	return text.slice(tailStart(text)).trim();
}

/** True when the text has block `n`. */
export function hasReply(text: string, n: number): boolean {
	return blocks(text.split("\n")).some((block) => block.n === n);
}

/** The number for the next reply: one more than the highest number of a block, and 1 when there is no block. */
export function nextReplyNumber(text: string): number {
	return Math.max(0, ...blocks(text.split("\n")).map((block) => block.n)) + 1;
}

/**
 * The text with the reply in block `n`. It only inserts: every character of `text` stays, in order. A text that
 * has block `n` comes back unchanged, so a second write of one reply changes nothing.
 * Throws when no marker can carry `n`, because the text would then never show that it has the reply.
 */
export function withReply(text: string, reply: Reply): string {
	// A round trip and not a range: `n` is right exactly when the marker written for it reads back as `n`, which
	// is how `hasReply` finds the block later.
	if (markerNumber(markerLine("end", reply.n), "end") !== reply.n) {
		throw new Error(`The number of a reply is a positive integer of at most 15 digits, not ${String(reply.n)}.`);
	}
	if (hasReply(text, reply.n)) {
		return text;
	}
	const cut = insertionPoint(text, reply.question);
	const before = text.slice(0, cut);
	const after = text.slice(cut);
	return before + gapBefore(before) + blockText(reply) + gapAfter(after) + after;
}
