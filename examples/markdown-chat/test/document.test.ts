import { fc, test } from "@fast-check/vitest";
import { describe, expect } from "vitest";
import { hasReply, nextReplyNumber, tail, withReply } from "../src/document.ts";

function start(n: number): string {
	return `<!-- petrus:assistant ${String(n)} -->`;
}

function end(n: number): string {
	return `<!-- petrus:end ${String(n)} -->`;
}

function text(...lines: readonly string[]): string {
	return lines.join("\n");
}

describe("tail", () => {
	test("is the whole text, trimmed, when there is no block", () => {
		expect(tail("\n  What is the capital of France?\n\n")).toBe("What is the capital of France?");
	});

	test("is the text after the last block, trimmed", () => {
		const document = text(
			"First?",
			"",
			start(1),
			"One.",
			end(1),
			"",
			"Second?",
			"",
			start(2),
			"Two.",
			end(2),
			"",
			"Third?",
			"",
		);
		expect(tail(document)).toBe("Third?");
	});

	test("is empty when only white space follows the last block", () => {
		expect(tail(text("First?", "", start(1), "One.", end(1), "", "  "))).toBe("");
		expect(tail(text(start(1), "One.", end(1)))).toBe("");
	});

	test("is empty for an empty text", () => {
		expect(tail("")).toBe("");
	});

	test("reads a marker with white space after it", () => {
		expect(tail(text("First?", `${start(1)}  `, "One.", `${end(1)}\t`, "Second?"))).toBe("Second?");
	});

	test("reads a text with CRLF line ends", () => {
		expect(tail(["First?", start(1), "One.", end(1), "Second?", ""].join("\r\n"))).toBe("Second?");
	});

	test("takes a start line with no end line as user text", () => {
		const document = text("First?", start(1), "Second?");
		expect(tail(document)).toBe(document);
	});

	test("takes an end line with another number as user text", () => {
		const document = text("First?", start(1), "One.", end(2));
		expect(tail(document)).toBe(document);
	});

	test("takes an end line before its start line as user text", () => {
		const document = text(end(1), "First?", start(1));
		expect(tail(document)).toBe(document);
	});

	test.each([
		["text after the marker", `${start(1)} x`],
		["white space before the marker", ` ${start(1)}`],
		["a backslash before the marker", `\\${start(1)}`],
		["the number zero", "<!-- petrus:assistant 0 -->"],
		["a number with a leading zero", "<!-- petrus:assistant 01 -->"],
		["no number", "<!-- petrus:assistant -->"],
		["a number with a sign", "<!-- petrus:assistant -1 -->"],
		["a number of 16 digits", "<!-- petrus:assistant 1000000000000000 -->"],
	])("takes a start line with %s as user text", (_case, line) => {
		const document = text("First?", line, "One.", end(1));
		expect(tail(document)).toBe(document);
		expect(hasReply(document, 1)).toBe(false);
	});
});

describe("hasReply", () => {
	const document = text("First?", "", start(1), "One.", end(1), "", "Second?", "", start(12), "Two.", end(12), "");

	test("is true for the number of a block", () => {
		expect(hasReply(document, 1)).toBe(true);
		expect(hasReply(document, 12)).toBe(true);
	});

	test("is false for a number with no block", () => {
		expect(hasReply(document, 2)).toBe(false);
		expect(hasReply("", 1)).toBe(false);
	});

	test("is false for a start line with no end line", () => {
		expect(hasReply(text("First?", start(1), "One."), 1)).toBe(false);
	});

	test("is false for a block inside another block", () => {
		const document = text(start(1), start(2), "Two.", end(2), end(1));
		expect(hasReply(document, 1)).toBe(true);
		expect(hasReply(document, 2)).toBe(false);
	});

	test("takes a start line as user text when another start line with its number comes before the end line", () => {
		const document = text(start(2), "First?", start(1), "One.", end(1), "Second?", start(2), "Two.", end(2));
		expect(hasReply(document, 1)).toBe(true);
		expect(hasReply(document, 2)).toBe(true);
		expect(tail(document)).toBe("");
	});
});

describe("nextReplyNumber", () => {
	test("is 1 when the text has no block", () => {
		expect(nextReplyNumber("")).toBe(1);
		expect(nextReplyNumber(text("First?", start(7), "Second?", end(8)))).toBe(1);
	});

	test("is one more than the highest number of a block, in any order of the blocks", () => {
		expect(nextReplyNumber(text(start(12), "Twelve.", end(12), "", start(3), "Three.", end(3)))).toBe(13);
	});

	test("does not count a marker inside a block", () => {
		expect(nextReplyNumber(text(start(1), start(5), "Five.", end(5), end(1)))).toBe(2);
	});

	test("counts a block with the highest number that a marker can carry", () => {
		const highest = 999_999_999_999_999;
		expect(nextReplyNumber(text(start(highest), "Last.", end(highest)))).toBe(highest + 1);
	});
});

describe("withReply", () => {
	test("puts the block after the question, with a blank line on each side", () => {
		const question = "What is the capital of France?";
		expect(withReply(question, { n: 1, question, answer: "Paris." })).toBe(
			text(question, "", start(1), "Paris.", end(1), "", ""),
		);
	});

	test("keeps text written below the question as the next message", () => {
		const question = "What is the capital of France?";
		const document = text(question, "", "And of Germany?", "");
		const replied = withReply(document, { n: 1, question, answer: "Paris." });
		expect(replied).toBe(text(question, "", start(1), "Paris.", end(1), "", "And of Germany?", ""));
		expect(tail(replied)).toBe("And of Germany?");
	});

	test("adds a blank line before text that starts on the line after the question", () => {
		const document = text("First?", "Second?");
		expect(withReply(document, { n: 1, question: "First?", answer: "One." })).toBe(
			text("First?", "", start(1), "One.", end(1), "", "Second?"),
		);
	});

	test("puts the block after the question of the tail, below the earlier blocks", () => {
		const document = text("First?", "", start(1), "One.", end(1), "", "Second?", "");
		expect(withReply(document, { n: 2, question: "Second?", answer: "Two." })).toBe(
			text("First?", "", start(1), "One.", end(1), "", "Second?", "", start(2), "Two.", end(2), "", ""),
		);
	});

	test("adds no line end that is already there", () => {
		const document = text("First?", "", "");
		expect(withReply(document, { n: 1, question: "First?", answer: "One." })).toBe(
			text("First?", "", start(1), "One.", end(1), "", ""),
		);
		const spaced = text("First?", "", "", "", "Second?");
		expect(withReply(spaced, { n: 1, question: "First?", answer: "One." })).toBe(
			text("First?", "", start(1), "One.", end(1), "", "", "", "Second?"),
		);
	});

	test("finds the question when spaces and tabs follow it on its line", () => {
		const document = "First? \t\n\nSecond?";
		const replied = withReply(document, { n: 1, question: "First?", answer: "One." });
		expect(replied).toBe(`${text("First?", "", start(1), "One.", end(1))} \t\n\nSecond?`);
		expect(tail(replied)).toBe("Second?");
	});

	test("finds the question when only white space follows it", () => {
		expect(withReply("First?  ", { n: 1, question: "First?", answer: "One." })).toBe(
			`${text("First?", "", start(1), "One.", end(1), "", "")}  `,
		);
	});

	test("puts the block above the tail when the question no longer starts the tail", () => {
		const document = text("First, in other words?", "", "Second?");
		const replied = withReply(document, { n: 1, question: "First?", answer: "One." });
		expect(replied).toBe(text(start(1), "One.", end(1), "", "First, in other words?", "", "Second?"));
		expect(tail(replied)).toBe(document);
	});

	test("puts the block above the tail when text continues on the last line of the question", () => {
		const document = text("First? And more.", "Second?", "");
		expect(withReply(document, { n: 1, question: "First?", answer: "One." })).toBe(
			text(start(1), "One.", end(1), "", "First? And more.", "Second?", ""),
		);
	});

	test("puts the block above the tail when other white space than spaces and tabs follows the question on its line", () => {
		const document = "First?\u00a0\nSecond?";
		expect(withReply(document, { n: 1, question: "First?", answer: "One." })).toBe(
			text(start(1), "One.", end(1), "", document),
		);
	});

	test("puts the block between the last block and a tail that the question no longer starts", () => {
		const document = text("First?", "", start(1), "One.", end(1), "", "Second, in other words?", "");
		const replied = withReply(document, { n: 2, question: "Second?", answer: "Two." });
		expect(replied).toBe(
			text("First?", "", start(1), "One.", end(1), "", start(2), "Two.", end(2), "", "Second, in other words?", ""),
		);
		expect(tail(replied)).toBe("Second, in other words?");
	});

	test("puts the block a blank line below a block that ends the text", () => {
		const document = text(start(1), "One.", end(1));
		expect(withReply(document, { n: 2, question: "", answer: "Two." })).toBe(
			text(start(1), "One.", end(1), "", start(2), "Two.", end(2), "", ""),
		);
	});

	test("starts the block on a new line after white space that does not end a line", () => {
		expect(withReply("  ", { n: 1, question: "", answer: "One." })).toBe(
			text("  ", start(1), "One.", end(1), "", ""),
		);
	});

	test("starts an empty text with the block", () => {
		expect(withReply("", { n: 1, question: "", answer: "One." })).toBe(text(start(1), "One.", end(1), "", ""));
	});

	test("finds the question in a text with CRLF line ends", () => {
		const document = "First?\r\n\r\nSecond?\r\n";
		const replied = withReply(document, { n: 1, question: "First?", answer: "One." });
		expect(replied).toBe(`${text("First?", "", start(1), "One.", end(1))}\r\n\r\nSecond?\r\n`);
		expect(tail(replied)).toBe("Second?");
	});

	test("returns the text unchanged when it has the block", () => {
		const document = text("First?", start(1), "One.", end(1), "Second?");
		expect(withReply(document, { n: 1, question: "Second?", answer: "Other." })).toBe(document);
	});

	test("puts a backslash before an answer line that is a marker", () => {
		const answer = text("One.", end(1), `${start(2)} `, "Two.", end(2), `\\${end(1)}`, `x ${end(1)}`);
		const replied = withReply("First?", { n: 1, question: "First?", answer });
		expect(replied).toBe(
			text(
				"First?",
				"",
				start(1),
				"One.",
				`\\${end(1)}`,
				`\\${start(2)} `,
				"Two.",
				`\\${end(2)}`,
				`\\${end(1)}`,
				`x ${end(1)}`,
				end(1),
				"",
				"",
			),
		);
		expect(hasReply(replied, 2)).toBe(false);
		expect(tail(replied)).toBe("");
	});

	test("keeps the lines of the answer as they are, an empty answer included", () => {
		expect(withReply("", { n: 1, question: "", answer: "" })).toBe(text(start(1), "", end(1), "", ""));
		expect(withReply("", { n: 1, question: "", answer: "\n One. \n" })).toBe(
			text(start(1), "", " One. ", "", end(1), "", ""),
		);
	});

	test.each([0, -1, 1.5, Number.NaN, 1_000_000_000_000_000])(
		"throws for the number %s, which no marker can carry",
		(n) => {
			expect(() => withReply("First?", { n, question: "First?", answer: "One." })).toThrow(
				"The number of a reply is a positive integer of at most 15 digits",
			);
		},
	);
});

/** Few numbers, so that markers often pair into blocks and a reply often meets markers with its own number. */
const numbers = [1, 2, 3, 4];
const numberArbitrary = fc.constantFrom(...numbers);

/**
 * What may stand at the end of a line: nothing, a space, a tab, the `\r` of a CRLF line end, a no-break space.
 * All of it is white space to the document, and only spaces and tabs may stand between a question and its line end.
 */
const lineEndArbitrary = fc.constantFrom("", " ", "\t", "\r", "\u00a0");

const markerArbitrary = fc
	.tuple(fc.constantFrom(start, end), numberArbitrary, lineEndArbitrary)
	.map(([marker, n, lineEnd]) => marker(n) + lineEnd);

/** Lines that are not markers: words, blank lines, and lines that only look like a marker, each with any line end. */
const plainLineArbitrary = fc
	.tuple(
		fc.oneof(
			fc.constantFrom(
				"",
				"word",
				"two words",
				"\u00a0indented",
				"<!-- petrus:end 0 -->",
				"<!-- petrus:assistant 01 -->",
				"<!-- petrus:assistant 1 --> x",
				"<!-- petrus:note -->",
				" <!-- petrus:end 1 -->",
				"\\<!-- petrus:end 1 -->",
			),
			fc.string(),
		),
		lineEndArbitrary,
	)
	.map(([words, lineEnd]) => words + lineEnd);

function textOf(line: fc.Arbitrary<string>): fc.Arbitrary<string> {
	return fc.array(line, { maxLength: 8 }).map((lines) => lines.join("\n"));
}

const plainTextArbitrary = textOf(plainLineArbitrary);

const blockArbitrary = fc
	.tuple(numberArbitrary, plainTextArbitrary)
	.map(([n, answer]) => text(start(n), answer, end(n)));

/** Texts with words, blank lines, whole blocks, and markers that pair, cross or stay alone. */
const textArbitrary = textOf(fc.oneof(plainLineArbitrary, markerArbitrary, blockArbitrary));

type PartOfTail = { readonly unit: "lines" | "characters"; readonly count: number };

/** The first lines of the tail, which still stand as a question, or its first characters, which may stop inside a line. */
function partOf(whole: string, { unit, count }: PartOfTail): string {
	return unit === "lines" ? whole.split("\n").slice(0, count).join("\n") : whole.slice(0, count);
}

const partOfTailArbitrary: fc.Arbitrary<PartOfTail> = fc.record({
	unit: fc.constantFrom("lines", "characters"),
	count: fc.integer({ min: 1, max: 12 }),
});

/** A text and a reply. The question is any text, or a part of the tail from its start. */
const replyToTextArbitrary = fc
	.record({
		document: textArbitrary,
		n: numberArbitrary,
		answer: textArbitrary,
		anyQuestion: textArbitrary,
		partOfTail: fc.option(partOfTailArbitrary, { nil: undefined }),
	})
	.map(({ document, n, answer, anyQuestion, partOfTail }) => ({
		document,
		reply: { n, answer, question: partOfTail === undefined ? anyQuestion : partOf(tail(document), partOfTail) },
	}));

/** A marker line as the format states it, written apart from the module so that the two can disagree. */
const markerPattern = /^<!-- petrus:(?:assistant|end) [1-9]\d{0,14} -->\s*$/;

describe("withReply, properties", () => {
	test.prop([numberArbitrary, plainTextArbitrary])(
		"a block holds the lines of an answer with no marker line exactly as they are",
		(n, answer) => {
			expect(withReply("", { n, question: "", answer })).toBe(text(start(n), answer, end(n), "", ""));
		},
	);

	test.prop([numberArbitrary, textArbitrary])(
		"a block holds each line of an answer, with one backslash before it only when the line is a marker",
		(n, answer) => {
			const written = answer.split("\n").map((line) => (markerPattern.test(line) ? `\\${line}` : line));
			expect(withReply("", { n, question: "", answer })).toBe(text(start(n), ...written, end(n), "", ""));
		},
	);

	test.prop([replyToTextArbitrary])(
		"only inserts: the text before and after one place stays as it is",
		({ document, reply }) => {
			const replied = withReply(document, reply);
			const cuts = Array.from({ length: document.length + 1 }, (_, cut) => cut);
			expect(replied.length).toBeGreaterThanOrEqual(document.length);
			expect(
				cuts.some((cut) => replied.startsWith(document.slice(0, cut)) && replied.endsWith(document.slice(cut))),
			).toBe(true);
		},
	);

	test.prop([replyToTextArbitrary])("changes nothing the second time", ({ document, reply }) => {
		const replied = withReply(document, reply);
		expect(withReply(replied, reply)).toBe(replied);
	});

	test.prop([textArbitrary, numberArbitrary, textArbitrary])(
		"a reply to the unchanged tail goes below it: the text has the block and the tail is empty",
		(document, n, answer) => {
			const question = tail(document);
			fc.pre(question !== "" && !hasReply(document, n));
			const replied = withReply(document, { n, question, answer });
			expect(hasReply(replied, n)).toBe(true);
			expect(tail(replied)).toBe("");
		},
	);

	test.prop([replyToTextArbitrary])(
		"takes from the tail only the question that still starts it, and nothing when it does not",
		({ document, reply }) => {
			fc.pre(!hasReply(document, reply.n));
			const question = reply.question.trim();
			const before = tail(document);
			const rest = before.slice(question.length);
			const stands = before.startsWith(question) && /^(?:[ \t]*\r?\n|$)/.test(rest);
			expect(tail(withReply(document, { ...reply, question }))).toBe(stands ? rest.trim() : before);
		},
	);

	test.prop([textArbitrary, textArbitrary, textArbitrary])(
		"the next reply number grows by one with each reply",
		(document, question, answer) => {
			const n = nextReplyNumber(document);
			expect(nextReplyNumber(withReply(document, { n, question, answer }))).toBe(n + 1);
		},
	);

	test.prop([textArbitrary, numberArbitrary, textArbitrary])(
		"an answer with marker lines adds its block and no other block",
		(document, n, answer) => {
			fc.pre(!hasReply(document, n));
			const replied = withReply(document, { n, question: tail(document), answer });
			expect(numbers.filter((other) => hasReply(replied, other))).toStrictEqual(
				numbers.filter((other) => other === n || hasReply(document, other)),
			);
			expect(tail(replied)).toBe("");
		},
	);
});
