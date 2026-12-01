// Runs the chat of one Markdown file:
// node examples/markdown-chat/src/main.ts <file.md> [--model <provider>/<id>] [--settle-ms <n>] [--view <port>]
// It is the composition root: the only file that reads the system clock, arms timers and reads the process. The
// OpenAI provider of pi-ai reads its key from OPENAI_API_KEY.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { runCommand } from "./command.ts";

/** Durable's own default wait before the first retry of a failed model request (see `HostOptions.modelRetryDelayMs`). */
const defaultModelRetryDelayMs = 2_000;

/**
 * Runs the command of this process over these models, and exits with its code. The models and the wait before a
 * retry of the model are parameters so that a test can run this same function in a process of its own with a faux
 * model, and kill or signal it without long waits.
 */
export async function runProcess(models: Models, modelRetryDelayMs: number): Promise<never> {
	const code = await runCommand({
		arguments: process.argv.slice(2),
		models,
		modelRetryDelayMs,
		// A new id at each run of the host: a save of this run must not meet the request id of a save of an earlier one.
		bootId: randomUUID(),
		// eslint-disable-next-line no-restricted-properties -- the composition root makes the clock that the runtime takes
		clock: { now: () => Date.now() },
		setTimer: (callback, delayMs) => {
			// eslint-disable-next-line no-restricted-globals -- the composition root makes the timers that the host takes
			const timer = setTimeout(callback, delayMs);
			return () => {
				clearTimeout(timer);
			};
		},
		onStopSignal: (listener) => {
			process.on("SIGINT", listener);
			process.on("SIGTERM", listener);
		},
		log: (line) => {
			console.log(line);
		},
		logError: (line) => {
			console.error(line);
		},
		viewerApp: join(import.meta.dirname, "..", "viewer", "dist"),
	});
	// After a second signal the close still runs, and it holds the process open: the exit must not wait for it.
	process.exit(code);
}

if (import.meta.main) {
	const models = createModels();
	models.setProvider(openaiProvider());
	await runProcess(models, defaultModelRetryDelayMs);
}
