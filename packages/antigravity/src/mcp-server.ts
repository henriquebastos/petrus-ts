import type { JsonValue } from "@earendil-works/chord/json";
import { compile, int, lit, nul, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { serializeJson } from "@petrus/host";
import type { PetrusTool, ToolContext } from "./mcp-tools.ts";
import { petrusTools } from "./mcp-tools.ts";
import { messageOf } from "./secrets.ts";

/** The MCP protocol version this server speaks when the client names none. */
export const MCP_PROTOCOL_VERSION = "2025-06-18";

type RequestId = string | number | null;

/** One JSON-RPC 2.0 answer: a result or an error, for the request with the same id. */
export type JsonRpcResponse =
	| { readonly jsonrpc: "2.0"; readonly id: RequestId; readonly result: JsonValue }
	| {
			readonly jsonrpc: "2.0";
			readonly id: RequestId;
			readonly error: { readonly code: number; readonly message: string };
	  };

/** A Petrus MCP server: it answers one parsed JSON-RPC message, or nothing for a notification. */
export type PetrusMcpServer = {
	readonly handle: (message: unknown) => Promise<JsonRpcResponse | undefined>;
};

/** The settings of `createPetrusMcpServer`. */
export type PetrusMcpServerOptions = ToolContext & {
	readonly version: string;
	readonly tools?: readonly PetrusTool[];
};

const requestSchema = compile(
	obj(
		{
			jsonrpc: lit("2.0"),
			id: opt(union([str(), int(), nul()])),
			method: str({ minLength: 1 }),
			params: opt(unknown()),
		},
		{ open: true },
	),
);
const initializeParams = compile(obj({ protocolVersion: opt(str()) }, { open: true }));
const callParams = compile(obj({ name: str({ minLength: 1 }), arguments: opt(unknown()) }, { open: true }));

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

/**
 * Creates the MCP server of Petrus. It speaks the tools part of MCP over JSON-RPC 2.0 (`initialize`, `ping`,
 * `tools/list`, `tools/call`) and validates every message and every tool's arguments with `pi-schema`. A tool that
 * fails answers a result with `isError: true` and the message, as MCP asks, so the model can correct the call.
 */
export function createPetrusMcpServer(options: PetrusMcpServerOptions): PetrusMcpServer {
	const tools = options.tools ?? petrusTools;
	const byName = new Map(tools.map((tool) => [tool.name, tool]));
	const answer = async (method: string, params: unknown): Promise<JsonValue | RpcFailure> => {
		if (method === "initialize") {
			return initializeResult(params, options.version);
		}
		if (method === "ping") {
			return {};
		}
		if (method === "tools/list") {
			return { tools: tools.map(describeTool) };
		}
		return method === "tools/call"
			? callTool(byName, params, options)
			: failure(METHOD_NOT_FOUND, `unknown method: ${method}`);
	};
	return {
		handle: async (message) => {
			const parsed = requestSchema.validate(message);
			if (!parsed.ok) {
				return errorResponse(null, INVALID_REQUEST, "not a JSON-RPC 2.0 request");
			}
			const result = await answer(parsed.value.method, parsed.value.params);
			const id = parsed.value.id;
			if (id === undefined) {
				return undefined;
			}
			return isFailure(result) ? errorResponse(id, result.code, result.message) : { jsonrpc: "2.0", id, result };
		},
	};
}

type RpcFailure = { readonly failure: true; readonly code: number; readonly message: string };

function failure(code: number, message: string): RpcFailure {
	return { failure: true, code, message };
}

function isFailure(value: JsonValue | RpcFailure): value is RpcFailure {
	return typeof value === "object" && value !== null && "failure" in value && value.failure === true;
}

function errorResponse(id: RequestId, code: number, message: string): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function initializeResult(params: unknown, version: string): JsonValue {
	const parsed = initializeParams.validate(params ?? {});
	const protocolVersion = parsed.ok ? (parsed.value.protocolVersion ?? MCP_PROTOCOL_VERSION) : MCP_PROTOCOL_VERSION;
	return {
		protocolVersion,
		capabilities: { tools: { listChanged: false } },
		serverInfo: { name: "petrus", version },
		instructions:
			"Petrus runs coloured Petri net workflows. Author a .pnet, check it with petrus_check, try scenarios with petrus_play, deploy with petrus_deploy, and settle dispatched operations with petrus_settle.",
	};
}

function describeTool(tool: PetrusTool): JsonValue {
	// A pi-schema schema is a JSON Schema document: plain JSON that MCP takes as the tool's inputSchema.
	return { name: tool.name, description: tool.description, inputSchema: serializeJson(tool.inputSchema) };
}

async function callTool(
	byName: ReadonlyMap<string, PetrusTool>,
	params: unknown,
	context: ToolContext,
): Promise<JsonValue | RpcFailure> {
	const parsed = callParams.validate(params);
	if (!parsed.ok) {
		return failure(INVALID_PARAMS, "tools/call needs a tool name");
	}
	const tool = byName.get(parsed.value.name);
	if (tool === undefined) {
		return failure(INVALID_PARAMS, `unknown tool: ${parsed.value.name}`);
	}
	try {
		const value = await tool.run(parsed.value.arguments ?? {}, context);
		return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], isError: false };
	} catch (error) {
		return { content: [{ type: "text", text: messageOf(error) }], isError: true };
	}
}

/**
 * Serves the MCP stdio transport: one JSON-RPC message per line in, one per line out. Lines that are no JSON get a
 * parse error; requests are answered in the order they finish.
 */
export async function serveMcpLines(
	server: PetrusMcpServer,
	lines: AsyncIterable<string>,
	write: (line: string) => void,
): Promise<void> {
	const inFlight: Promise<void>[] = [];
	for await (const line of lines) {
		if (line.trim() === "") {
			continue;
		}
		inFlight.push(answerLine(server, line, write));
	}
	await Promise.all(inFlight);
}

async function answerLine(server: PetrusMcpServer, line: string, write: (line: string) => void): Promise<void> {
	const message = parseLine(line);
	const response =
		message === undefined ? errorResponse(null, PARSE_ERROR, "invalid JSON") : await server.handle(message.value);
	if (response !== undefined) {
		write(`${JSON.stringify(response)}\n`);
	}
}

function parseLine(line: string): { readonly value: unknown } | undefined {
	try {
		return { value: JSON.parse(line) };
	} catch {
		return undefined;
	}
}
