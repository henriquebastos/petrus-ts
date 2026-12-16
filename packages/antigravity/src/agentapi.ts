import type { Static } from "@earendil-works/pi-schema";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { CommandRunner } from "@petrus/host";
import { redactSecrets } from "./secrets.ts";

/** A request to `agentapi new-conversation`. */
export type NewConversationRequest = {
	readonly title: string;
	readonly prompt: string;
	readonly profile: string | undefined;
	readonly model: string | undefined;
};

/** A request to `agentapi send-message --as-user`. */
export type SendMessageRequest = {
	readonly conversationId: string;
	readonly prompt: string;
	readonly model: string | undefined;
};

/** The `agentapi` CLI that Antigravity puts on every sidecar's path. */
export type AgentApi = {
	/** Starts a conversation, as a Custom Agent when `profile` is set, and returns its id. */
	readonly newConversation: (request: NewConversationRequest, signal: AbortSignal) => Promise<string>;
	/** Sends the prompt to the conversation as if the user wrote it, which wakes an idle agent. */
	readonly sendMessage: (request: SendMessageRequest, signal: AbortSignal) => Promise<void>;
};

const idAnswerSchema = obj(
	{
		conversationId: opt(str({ minLength: 1 })),
		conversation_id: opt(str({ minLength: 1 })),
		id: opt(str({ minLength: 1 })),
		conversation: opt(obj({ id: opt(str({ minLength: 1 })) }, { open: true })),
	},
	{ open: true },
);
const idAnswer = compile(idAnswerSchema);
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Creates the `agentapi` client. With `executable` (`ANTIGRAVITY_AGENTAPI_EXE`) it calls the language server's
 * `agentapi` subcommand directly, as Antigravity's sidecar SDK does; otherwise the `agentapi` shim on the path.
 * The prompt follows `--`, so a prompt that starts with a dash is never read as a flag. Errors carry the exit code
 * and the redacted start of stderr, never the prompt.
 */
export function createAgentApi(options: {
	readonly executable: string | undefined;
	readonly runCommand: CommandRunner;
	readonly cwd: string | undefined;
	readonly secrets: readonly (string | undefined)[];
}): AgentApi {
	const run = async (args: readonly string[], signal: AbortSignal): Promise<string> => {
		const invocation = invocationOf(options.executable, args);
		const result = await options.runCommand(invocation.command, invocation.args, {
			...cwdOption(options.cwd),
			signal,
		});
		if (result.exitCode !== 0) {
			throw new Error(failureMessage(args, result, options.secrets));
		}
		return result.stdout;
	};
	return {
		newConversation: async (request, signal) => {
			const stdout = await run(
				[
					"new-conversation",
					...optionalFlag("profile", request.profile),
					`--title=${request.title}`,
					...optionalFlag("model", request.model),
					"--",
					request.prompt,
				],
				signal,
			);
			return parseConversationId(stdout);
		},
		sendMessage: async (request, signal) => {
			await run(
				[
					"send-message",
					"--as-user",
					...optionalFlag("model", request.model),
					"--",
					request.conversationId,
					request.prompt,
				],
				signal,
			);
		},
	};
}

function invocationOf(
	executable: string | undefined,
	args: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
	return executable === undefined
		? { command: "agentapi", args }
		: { command: executable, args: ["agentapi", ...args] };
}

function cwdOption(cwd: string | undefined): { readonly cwd?: string } {
	return cwd === undefined ? {} : { cwd };
}

function failureMessage(
	args: readonly string[],
	result: { readonly exitCode: number | null; readonly stderr: string },
	secrets: readonly (string | undefined)[],
): string {
	const detail = redactSecrets(result.stderr, secrets);
	return `agentapi ${args[0] ?? ""} failed (exit ${String(result.exitCode)}): ${detail}`;
}

function optionalFlag(name: string, value: string | undefined): readonly string[] {
	return value !== undefined ? [`--${name}=${value}`] : [];
}

/**
 * The id of the conversation that `agentapi new-conversation` printed: a JSON answer with a conversation id, or
 * else the first UUID of the output.
 */
export function parseConversationId(stdout: string): string {
	const fromJson = idFromJson(stdout);
	const found = fromJson ?? uuidPattern.exec(stdout)?.[0];
	if (found === undefined) {
		throw new Error("agentapi new-conversation printed no conversation id");
	}
	return found;
}

function idFromJson(stdout: string): string | undefined {
	const parsed = idAnswer.validate(safeJson(stdout));
	return parsed.ok ? firstId(parsed.value) : undefined;
}

function firstId(answer: Static<typeof idAnswerSchema>): string | undefined {
	return [answer.conversationId, answer.conversation_id, answer.conversation?.id, answer.id].find(
		(id) => id !== undefined,
	);
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
