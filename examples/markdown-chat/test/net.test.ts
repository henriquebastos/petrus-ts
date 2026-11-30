import { fc, test } from "@fast-check/vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect } from "vitest";
import { nextReplyNumber, tail } from "../src/document.ts";
import type { Assistant, ChatFile } from "../src/net.ts";
import { answer, idle, markdownChatHandlers } from "../src/net.ts";
import type { Desk, PlaceCounts, Process } from "./desk.ts";
import { context, createDesk, cyclePlaces, isPlantedCrash } from "./desk.ts";
import type { FauxModel } from "./faux-model.ts";
import { answerTo, fauxModel, textOf } from "./faux-model.ts";
import type { MemoryFile } from "./memory-file.ts";
import { memoryFile } from "./memory-file.ts";

function lines(...parts: readonly string[]): string {
	return parts.join("\n");
}

/** The lines of block `n` with this answer, as `src/document.ts` writes them. */
function block(n: number, written: string): readonly string[] {
	return [`<!-- petrus:assistant ${String(n)} -->`, written, `<!-- petrus:end ${String(n)} -->`];
}

function tokensInCycle(marking: PlaceCounts): number {
	return cyclePlaces.reduce((sum, place) => sum + (marking[place] ?? 0), 0);
}

/** The place of the cycle that holds its token, or `none` before the first commit of the net instance. */
function placeOfToken(marking: PlaceCounts | undefined): string {
	return cyclePlaces.find((place) => (marking?.[place] ?? 0) > 0) ?? "none";
}

/** The marking between two cycles: the token is on `idle`, and no save waits. */
const resting: PlaceCounts = { [idle.id]: 1 };

/** The desks of the running test. After each test of the chat, every commit of each of them must hold one token in the cycle. */
const desks: Desk[] = [];

function newDesk(): Desk {
	const desk = createDesk();
	desks.push(desk);
	return desk;
}

/** A process of the host from its start to its close. `work` gets the process after the cycle's token is enqueued. */
async function hosted<T>(
	desk: Desk,
	file: ChatFile<number>,
	model: FauxModel,
	work: (process: Process) => Promise<T>,
	crashAt?: number,
): Promise<T> {
	const process = await desk.open(file, model, crashAt);
	try {
		await process.start();
		return await work(process);
	} finally {
		await process.close();
	}
}

/** The host reports one save of the file, and the tasks run until none is left. */
async function save(process: Process, name: string): Promise<void> {
	await process.saved(name);
	await process.settle();
}

/** The user's messages in the transcript of the conversation, oldest first. */
async function askedOf(process: Process): Promise<readonly string[]> {
	const view = await process.conversation.context(context);
	return view.messages.flatMap((message) => (message.role === "user" ? [textOf(message)] : []));
}

/** The file as the handlers see it, where the user saves right after some of their reads. `saveAfter` gets the number of the read, from 1, and the text that was read; it returns the user's new text, or `undefined` for no save. */
function savedAfterReads(
	file: MemoryFile,
	saveAfter: (read: number, text: string) => string | undefined,
): ChatFile<number> {
	let reads = 0;
	return {
		read: async () => {
			const state = await file.read();
			reads += 1;
			const next = saveAfter(reads, state.text);
			if (next !== undefined) {
				file.save(next);
			}
			return state;
		},
		write: file.write,
	};
}

/**
 * The time for the property of the chat. Its 100 runs open about 140 Harnesses and make about 2,200 storage
 * commits. That takes 0.3 to 0.5 s alone and 1.0 to 1.4 s in the whole suite with coverage. In the coverage run
 * inside the Fallow gate, while the other gate tests load the machine, it took 1.2 to 5.9 s over 30 runs, and 2 of
 * them passed Vitest's default of 5 s. The time is the work of the Harness: four fifths go to running the tasks,
 * and nothing waits on a clock. Fewer runs or smaller cases would test less, so the property gets the time.
 */
const propertyTimeoutMs = 30_000;

describe("markdown chat", () => {
	afterEach(() => {
		const counts = desks.splice(0).map((desk) => desk.history().map(tokensInCycle));
		expect(counts.flat().length).toBeGreaterThan(0);
		expect(counts).toStrictEqual(counts.map((ofDesk) => ofDesk.map(() => 1)));
	});

	test("one save of a file with a message puts one block with the model's answer below the message, and the tail is empty", async () => {
		const desk = newDesk();
		const file = memoryFile("What is the capital of France?\n");
		const model = fauxModel();
		const fired = await hosted(desk, file, model, async (process) => {
			await save(process, "1");
			return process.fired();
		});
		expect(file.text()).toBe(
			lines("What is the capital of France?", "", ...block(1, answerTo("What is the capital of France?")), "", ""),
		);
		expect(fired).toStrictEqual([
			"read",
			"read:message",
			"answer",
			"answer:answered",
			"publish",
			"publish:published",
			"read",
			"read:nothing",
		]);
		expect(desk.unanswered()).toStrictEqual([]);
		expect(desk.published()).toStrictEqual([1]);
		expect(tail(file.text())).toBe("");
		expect(model.requests()).toStrictEqual([["What is the capital of France?"]]);
		expect(desk.history().map(placeOfToken)).toStrictEqual([
			"idle",
			"read:busy",
			"answer:busy",
			"publish:busy",
			"read:busy",
			"idle",
		]);
		expect(desk.history().at(-1)).toStrictEqual(resting);
		expect(desk.reports()).toStrictEqual([]);
	});

	test.each([
		["an empty file", memoryFile("")],
		["a file with only white space", memoryFile("\n \n")],
		["a missing file", memoryFile()],
	])("a save of %s ends read with nothing, calls no model and writes nothing", async (_case, file) => {
		const desk = newDesk();
		const model = fauxModel();
		const before = file.text();
		await hosted(desk, file, model, (process) => save(process, "1"));
		expect(desk.history().map(placeOfToken)).toStrictEqual(["idle", "read:busy", "idle"]);
		expect(desk.history().at(-1)).toStrictEqual(resting);
		expect(model.requests()).toStrictEqual([]);
		expect(file.writes()).toBe(0);
		expect(file.text()).toBe(before);
	});

	test("the second turn gives the model the first turn, and its answer goes into the second block", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		await hosted(desk, file, model, async (process) => {
			await save(process, "1");
			file.save(`${file.text()}Second?\n`);
			await save(process, "2");
		});
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(file.text()).toBe(
			lines(
				"First?",
				"",
				...block(1, answerTo("First?")),
				"",
				"Second?",
				"",
				...block(2, answerTo("Second?")),
				"",
				"",
			),
		);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("text appended while the answer runs stays in the file and is answered next, in its own block, with no new save from the host", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		model.respond((asked) => {
			if (model.requests().length === 1) {
				file.save(`${file.text()}\nSecond?\n`);
			}
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		await hosted(desk, file, model, (process) => save(process, "1"));
		expect(file.text()).toBe(
			lines(
				"First?",
				"",
				...block(1, answerTo("First?")),
				"",
				"Second?",
				"",
				...block(2, answerTo("Second?")),
				"",
				"",
			),
		);
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(desk.history().at(-1)).toStrictEqual(resting);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("a question edited while the answer runs gets the block above it and is answered next", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		model.respond((asked) => {
			if (model.requests().length === 1) {
				file.save("First, in other words?\n");
			}
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		await hosted(desk, file, model, (process) => save(process, "1"));
		expect(file.text()).toBe(
			lines(
				...block(1, answerTo("First?")),
				"",
				"First, in other words?",
				"",
				...block(2, answerTo("First, in other words?")),
				"",
				"",
			),
		);
		expect(model.requests().at(-1)).toStrictEqual(["First?", answerTo("First?"), "First, in other words?"]);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("a new Harness over the same storage between two turns continues the conversation", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		await hosted(desk, file, model, (process) => save(process, "1"));
		file.save(`${file.text()}Second?\n`);
		const asked = await hosted(desk, file, model, async (process) => {
			await save(process, "2");
			return askedOf(process);
		});
		expect(model.requests()).toStrictEqual([["First?"], ["First?", answerTo("First?"), "Second?"]]);
		expect(asked).toStrictEqual(["First?", "Second?"]);
		expect(file.text()).toBe(
			lines(
				"First?",
				"",
				...block(1, answerTo("First?")),
				"",
				"Second?",
				"",
				...block(2, answerTo("Second?")),
				"",
				"",
			),
		);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("after a clean close while the model answers, a new Harness over the same storage leaves one block, written once, and the message once in the transcript", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		const requested = Promise.withResolvers<undefined>();
		// The first request waits until the Harness gives it up, as a request to a provider does at a close.
		model.respond(async (asked, signal) => {
			if (model.requests().length === 1) {
				requested.resolve(undefined);
				await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
			}
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
		const first = await desk.open(file, model);
		await first.start();
		await first.saved("1");
		// The close ends this wait: the tasks have not come to rest.
		const settling = first.settle().catch((error: unknown) => error);
		await requested.promise;
		await first.close();
		expect(await settling).toStrictEqual(new Error("the Session ended while the test waited on it"));
		expect(placeOfToken(desk.history().at(-1))).toBe("answer:busy");
		const asked = await hosted(desk, file, model, async (process) => {
			await save(process, "1");
			return askedOf(process);
		});
		expect(file.text()).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
		expect(file.writes()).toBe(1);
		expect(asked).toStrictEqual(["First?"]);
		expect(model.requests()).toStrictEqual([["First?"], ["First?"]]);
		expect(desk.history().at(-1)).toStrictEqual(resting);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("after a stop at any commit of one turn, a new Harness over the same storage leaves one block for the message and the message once in the transcript", async () => {
		const question = "What is the capital of France?";
		const turn = (process: Process): Promise<void> => save(process, "1");
		const whole = newDesk();
		await hosted(whole, memoryFile(`${question}\n`), fauxModel(), turn);
		const stops: unknown[] = [];
		for (let crashAt = 0; crashAt < whole.commits(); crashAt += 1) {
			const desk = newDesk();
			const file = memoryFile(`${question}\n`);
			const model = fauxModel();
			const stop: unknown = await hosted(desk, file, model, turn, crashAt).catch((error: unknown) => error);
			expect(isPlantedCrash(stop)).toBe(true);
			stops.push({
				token: placeOfToken(desk.history().at(-1)),
				asked: model.requests().length,
				writes: file.writes(),
			});
			const asked = await hosted(desk, file, model, async (process) => {
				await turn(process);
				return askedOf(process);
			});
			expect(file.text()).toBe(lines(question, "", ...block(1, answerTo(question)), "", ""));
			expect(file.writes()).toBe(1);
			// The run that wrote the block said so, and a second run of `publish` after the stop did not say it again.
			expect(desk.published()).toStrictEqual([1]);
			expect(asked).toStrictEqual([question]);
			expect(model.requests().every((request) => request.length === 1 && request[0] === question)).toBe(true);
			expect(desk.history().at(-1)).toStrictEqual(resting);
		}
		// The stops cover: right after the save was enqueued, with `answer` in flight after the model got the message,
		// and after `publish` wrote the file but before its result was committed.
		expect(stops).toContainEqual({ token: "read:busy", asked: 0, writes: 0 });
		expect(stops).toContainEqual({ token: "answer:busy", asked: 1, writes: 0 });
		expect(stops).toContainEqual({ token: "publish:busy", asked: 1, writes: 1 });
	});

	test("a new storage over a file with blocks 1 to 3 and a tail gives one new block, numbered 4, and one model call", async () => {
		const before = lines(
			"First?",
			"",
			...block(1, "One."),
			"",
			"Second?",
			"",
			...block(2, "Two."),
			"",
			"Third?",
			"",
			...block(3, "Three."),
			"",
			"Fourth?",
		);
		const desk = newDesk();
		const file = memoryFile(`${before}\n`);
		const model = fauxModel();
		await hosted(desk, file, model, (process) => save(process, "1"));
		expect(file.text()).toBe(lines(before, "", ...block(4, answerTo("Fourth?")), "", ""));
		expect(model.requests()).toStrictEqual([["Fourth?"]]);
		expect(file.writes()).toBe(1);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("a save by the user between the read and the write of publish survives, and the block is there", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		// Read 1 is the one of `read`, and read 2 the first of `publish`.
		const edited = savedAfterReads(file, (reads, text) => (reads === 2 ? `${text}\nSecond?\n` : undefined));
		await hosted(desk, edited, model, (process) => save(process, "1"));
		expect(file.text()).toBe(
			lines(
				"First?",
				"",
				...block(1, answerTo("First?")),
				"",
				"Second?",
				"",
				...block(2, answerTo("Second?")),
				"",
				"",
			),
		);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("publish throws after the file changed at each of its three attempts, and its next run writes the block", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		const edited = savedAfterReads(file, (reads, text) => (reads >= 2 && reads <= 4 ? `${text} ` : undefined));
		await hosted(desk, edited, model, (process) => save(process, "1"));
		expect(desk.reports()).toStrictEqual([new Error("The file changed during each of 3 attempts to write reply 1.")]);
		expect(file.text()).toBe(`${lines("First?", "", ...block(1, answerTo("First?")))}\n\n   `);
		expect(file.writes()).toBe(1);
		expect(desk.history().at(-1)).toStrictEqual(resting);
	});

	test("a model error gives one block with a note that names the reason, and the next message is answered", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		model.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "the model is not there" }));
		await hosted(desk, file, model, async (process) => {
			await save(process, "1");
			const note = "The assistant did not answer this message (model_error). Write the message again to ask again.";
			expect(file.text()).toBe(lines("First?", "", ...block(1, note), "", ""));
			expect(model.requests()).toStrictEqual([["First?"]]);
			expect(await process.fired()).toStrictEqual([
				"read",
				"read:message",
				"answer",
				"answer:unanswered",
				"publish",
				"publish:published",
				"read",
				"read:nothing",
			]);
			model.respond((asked) => fauxAssistantMessage(answerTo(asked.at(-1) ?? "")));
			file.save(`${file.text()}First, again?\n`);
			await save(process, "2");
			expect(file.text()).toBe(
				lines(
					"First?",
					"",
					...block(1, note),
					"",
					"First, again?",
					"",
					...block(2, answerTo("First, again?")),
					"",
					"",
				),
			);
		});
		expect(desk.history().at(-1)).toStrictEqual(resting);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("a model error gives its error text to the host, and the block holds only the note with the reason", async () => {
		const desk = newDesk();
		const file = memoryFile("First?\n");
		const model = fauxModel();
		model.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "401: the key is wrong" }));
		await hosted(desk, file, model, (process) => save(process, "1"));
		expect(desk.unanswered()).toStrictEqual([{ n: 1, reason: "model_error", detail: "401: the key is wrong" }]);
		expect(file.text()).toBe(
			lines(
				"First?",
				"",
				...block(
					1,
					"The assistant did not answer this message (model_error). Write the message again to ask again.",
				),
				"",
				"",
			),
		);
		expect(desk.reports()).toStrictEqual([]);
	});

	test("a file whose highest block has the last number stops read before the model is asked, and the message is answered once the user removes that block", async () => {
		const desk = newDesk();
		const file = memoryFile(lines(...block(999_999_999_999_999, "Last."), "", "First?", ""));
		const model = fauxModel();
		const atRemoval: unknown[] = [];
		// Reads 1 to 3 are runs of `read`, each with a result that does not fit. After the third the user removes the block.
		const edited = savedAfterReads(file, (reads) => {
			if (reads !== 3) {
				return undefined;
			}
			atRemoval.push({ asked: model.requests().length, writes: file.writes(), reports: desk.reports().length });
			return "First?\n";
		});
		await hosted(desk, edited, model, (process) => save(process, "1"));
		expect(atRemoval).toStrictEqual([{ asked: 0, writes: 0, reports: 2 }]);
		// The runtime refuses the result, reports it, and runs `read` again: the number after the last one fits no token.
		const refusals = desk.reports().map((report) => String(report).includes('"n":1000000000000000'));
		expect(refusals).toStrictEqual([true, true, true]);
		expect(file.text()).toBe(lines("First?", "", ...block(1, answerTo("First?")), "", ""));
		expect(model.requests()).toStrictEqual([["First?"]]);
		expect(desk.history().at(-1)).toStrictEqual(resting);
	});

	test.prop([fc.array(fc.boolean(), { maxLength: 4 }), fc.option(fc.nat({ max: 60 }), { nil: undefined })])(
		"each paragraph is answered once and stays in the file, for any paragraphs written while answers run and a stop at any commit",
		async (writesDuring, crashAt) => {
			const desk = newDesk();
			const file = memoryFile("Paragraph 1.\n");
			const model = fauxModel();
			const paragraphs = ["Paragraph 1."];
			model.respond(() => {
				const request = model.requests().length;
				if (writesDuring[request - 1] === true) {
					paragraphs.push(`Paragraph ${String(paragraphs.length + 1)}.`);
					file.save(`${file.text()}\n${paragraphs.at(-1) ?? ""}\n`);
				}
				return fauxAssistantMessage(`Reply ${String(request)}.`);
			});
			const turn = async (process: Process): Promise<readonly string[]> => {
				await save(process, "1");
				return askedOf(process);
			};
			const asked = await hosted(desk, file, model, turn, crashAt).catch((error: unknown) => {
				expect(isPlantedCrash(error)).toBe(true);
				return hosted(desk, file, model, turn);
			});
			const timesIn = (text: string, part: string): number => text.split(part).length - 1;
			expect(tail(file.text())).toBe("");
			expect(paragraphs.map((paragraph) => timesIn(file.text(), paragraph))).toStrictEqual(paragraphs.map(() => 1));
			expect(paragraphs.map((paragraph) => timesIn(asked.join("\n"), paragraph))).toStrictEqual(
				paragraphs.map(() => 1),
			);
			expect(nextReplyNumber(file.text()) - 1).toBe(asked.length);
			expect(desk.history().at(-1)).toStrictEqual(resting);
		},
		propertyTimeoutMs,
	);
});

describe("markdownChatHandlers", () => {
	test("a handler throws for a token that does not fit its colour set, which is a bug in the net", async () => {
		const assistant: Assistant = { ask: () => Promise.resolve({ status: "answered", text: "One." }) };
		const answerer = markdownChatHandlers(memoryFile(), assistant, {
			published: () => undefined,
			unanswered: () => undefined,
		}).find((handler) => handler.transition.id === answer.id);
		const signal = new AbortController().signal;
		await expect(answerer?.run({ message: "First?" }, { operationId: "answer/1", signal })).rejects.toThrow(
			new TypeError('"First?" does not fit its colour set'),
		);
	});
});
