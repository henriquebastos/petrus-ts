import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { runProcess } from "../src/main.ts";
import { answerTo, fauxModel } from "./faux-model.ts";

/**
 * The path of this script. Run as a process it is `src/main.ts` with a faux model in the place of OpenAI, so a
 * test can kill and signal a real process of the host. The variable FAUX_MODEL says what the model does with a
 * request: `answers` at once, and prints `model saw <n> messages`; `holds` it until the Harness gives it up, as a
 * provider does while it works; or `ignores` that, as a provider that does not hear its abort. The last two print
 * `model asked` first.
 */
export const fauxChat: string = import.meta.filename;

/** The model reference to give the script as `--model`. */
export const fauxModelName: string = nameOf(fauxModel());

function nameOf(model: ReturnType<typeof fauxModel>): string {
	return `${model.ref.provider}/${model.ref.modelId}`;
}

function modelThat(behaves: string | undefined): ReturnType<typeof fauxModel> {
	const model = fauxModel();
	if (behaves === "answers") {
		model.respond((asked) => {
			console.log(`model saw ${String(asked.length)} messages`);
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
	}
	if (behaves === "holds" || behaves === "ignores") {
		model.respond(async (asked, signal) => {
			console.log("model asked");
			await new Promise((resolve) => {
				if (behaves === "holds") {
					signal?.addEventListener("abort", resolve, { once: true });
				} else {
					// An open request to a provider keeps the process alive; so does this timer.
					setInterval(() => undefined, 60_000);
				}
			});
			return fauxAssistantMessage(answerTo(asked.at(-1) ?? ""));
		});
	}
	return model;
}

if (import.meta.main) {
	// A short wait before Durable retries the model, so that a test that kills the process at each request ends soon.
	await runProcess(modelThat(process.env.FAUX_MODEL).models, 10);
}
