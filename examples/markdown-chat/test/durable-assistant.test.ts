import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, test } from "vitest";
import { durableAssistant } from "../src/durable-assistant.ts";
import type { Process } from "./desk.ts";
import { context, createDesk } from "./desk.ts";
import type { FauxModel } from "./faux-model.ts";
import { answerTo, fauxModel } from "./faux-model.ts";
import { memoryFile } from "./memory-file.ts";

/** A process whose conversation the tests ask directly. Its net stays empty: no token is delivered. */
async function opened(model: FauxModel): Promise<Process> {
	return createDesk().open(memoryFile(), model);
}

const never = new AbortController().signal;

describe("durableAssistant", () => {
	test("gives the text of the model's answer, without its thinking", async () => {
		const model = fauxModel();
		model.respond(() => fauxAssistantMessage([fauxThinking("France, so:"), fauxText("Paris"), fauxText(".")]));
		const process = await opened(model);
		const assistant = durableAssistant(Promise.resolve(process.conversation));
		await expect(assistant.ask("What is the capital of France?", "answer/1", never)).resolves.toStrictEqual({
			status: "answered",
			text: "Paris.",
		});
		await process.close();
	});

	test("a second ask under the same request id gets the answer of the first, and the model is asked once", async () => {
		const model = fauxModel();
		const process = await opened(model);
		const assistant = durableAssistant(Promise.resolve(process.conversation));
		const first = await assistant.ask("First?", "answer/1", never);
		const second = await assistant.ask("First?", "answer/1", never);
		expect(first).toStrictEqual({ status: "answered", text: answerTo("First?") });
		expect(second).toStrictEqual(first);
		expect(model.requests()).toStrictEqual([["First?"]]);
		await process.close();
	});

	test("an ask stops waiting when its signal aborts, and the same request id still gets the answer", async () => {
		const model = fauxModel();
		const asked = Promise.withResolvers<undefined>();
		const release = Promise.withResolvers<undefined>();
		model.respond(async (messages) => {
			asked.resolve(undefined);
			await release.promise;
			return fauxAssistantMessage(answerTo(messages.at(-1) ?? ""));
		});
		const process = await opened(model);
		const assistant = durableAssistant(Promise.resolve(process.conversation));
		const stop = new AbortController();
		const stopped = assistant.ask("First?", "answer/1", stop.signal);
		await asked.promise;
		stop.abort(new Error("the handler's task ended"));
		await expect(stopped).rejects.toThrow("the handler's task ended");
		release.resolve(undefined);
		await expect(assistant.ask("First?", "answer/1", never)).resolves.toStrictEqual({
			status: "answered",
			text: answerTo("First?"),
		});
		expect(model.requests()).toStrictEqual([["First?"]]);
		await process.close();
	});

	test("a model error ends the ask as unanswered with Durable's reason and the text of the error", async () => {
		const model = fauxModel();
		model.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "the model is not there" }));
		const process = await opened(model);
		const assistant = durableAssistant(Promise.resolve(process.conversation));
		await expect(assistant.ask("First?", "answer/1", never)).resolves.toStrictEqual({
			status: "unanswered",
			reason: "model_error",
			detail: "the model is not there",
		});
		await process.close();
	});

	test("a run that the host aborts ends the ask as unanswered with the reason and no detail", async () => {
		const model = fauxModel();
		const requested = Promise.withResolvers<undefined>();
		model.respond(async (_messages, signal) => {
			requested.resolve(undefined);
			await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
			return fauxAssistantMessage("Too late.");
		});
		const process = await opened(model);
		const assistant = durableAssistant(Promise.resolve(process.conversation));
		const asking = assistant.ask("First?", "answer/1", never);
		await requested.promise;
		await process.conversation.abort(context);
		await expect(asking).resolves.toStrictEqual({ status: "unanswered", reason: "aborted", detail: undefined });
		await process.close();
	});
});
