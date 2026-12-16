#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import { createPetrusClient } from "@petrus/host";
import { runAntigravityDoctor } from "../src/doctor.ts";
import { readAntigravityEnvironment } from "../src/environment.ts";
import { defaultAntigravityPaths, writeAntigravityPlugin } from "../src/plugin-bundle.ts";
import { firstDefined } from "./node-seams.ts";

const usage = `Usage:
  petrus-antigravity install [<plugin dir>] [--target <plugin dir>] [--socket <path>] [--alerts <path>] [--workspace <uri>,...] [--grant <grant>,...] [--mcp-auto-start <db>]
  petrus-antigravity doctor [<plugin dir>] [--target <plugin dir>] [--socket <path>] [--config <path>]
`;

const sidecarSocketSchema = compile(
	obj({ env: opt(obj({ PETRUS_SOCKET: opt(str({ minLength: 1 })) }, { open: true })) }, { open: true }),
);

const INSTALL_FLAGS = new Set(["target", "socket", "alerts", "workspace", "grant", "mcp-auto-start"]);
const DOCTOR_FLAGS = new Set(["target", "socket", "config"]);

type ParsedSubcommandArgs = {
	readonly flags: ReadonlyMap<string, string>;
	readonly targetPositional: string | undefined;
};

function list(raw: string | undefined): readonly string[] {
	return raw === undefined ? [] : raw.split(",").filter((item) => item !== "");
}

function autoStartOption(raw: string | undefined): { readonly mcpAutoStartDb?: string } {
	return raw === undefined ? {} : { mcpAutoStartDb: resolve(raw) };
}

function assertAllowedFlag(name: string, allowed: ReadonlySet<string>): void {
	if (!allowed.has(name)) {
		throw new Error(`unknown flag --${name}`);
	}
}

function assertDefinedValue(name: string, value: string | undefined): string {
	if (value === undefined) {
		throw new Error(`flag --${name} requires a value`);
	}
	return value;
}

function assertNotEmpty(name: string, value: string): string {
	if (value === "") {
		throw new Error(`flag --${name} requires a value`);
	}
	return value;
}

function assertNotFlag(name: string, value: string): string {
	if (value.startsWith("-")) {
		throw new Error(`flag --${name} requires a value`);
	}
	return value;
}

function assertNonEmptyValue(name: string, value: string | undefined): string {
	return assertNotFlag(name, assertNotEmpty(name, assertDefinedValue(name, value)));
}

function parseEqualsFlag(
	token: string,
	eqIndex: number,
	allowed: ReadonlySet<string>,
	flags: Map<string, string>,
): void {
	const name = token.slice(2, eqIndex);
	assertAllowedFlag(name, allowed);
	flags.set(name, assertNonEmptyValue(name, token.slice(eqIndex + 1)));
}

function parseSplitFlag(
	token: string,
	next: string | undefined,
	allowed: ReadonlySet<string>,
	flags: Map<string, string>,
): number {
	const name = token.slice(2);
	assertAllowedFlag(name, allowed);
	flags.set(name, assertNonEmptyValue(name, next));
	return 2;
}

function consumeFlagToken(
	token: string,
	next: string | undefined,
	allowed: ReadonlySet<string>,
	flags: Map<string, string>,
): number {
	const eqIndex = token.indexOf("=");
	if (eqIndex !== -1) {
		parseEqualsFlag(token, eqIndex, allowed, flags);
		return 1;
	}
	return parseSplitFlag(token, next, allowed, flags);
}

function recordPositional(current: string | undefined, token: string): string {
	if (current !== undefined) {
		throw new Error(`unexpected extra argument: ${token}`);
	}
	return token;
}

function assertKnownShortOrPositional(token: string): void {
	if (token.startsWith("-")) {
		throw new Error(`unknown flag ${token}`);
	}
}

type ParseState = {
	readonly flags: Map<string, string>;
	targetPositional: string | undefined;
};

function stepToken(
	token: string,
	next: string | undefined,
	index: number,
	state: ParseState,
	allowed: ReadonlySet<string>,
): number {
	if (token.startsWith("--")) {
		return index + consumeFlagToken(token, next, allowed, state.flags);
	}
	assertKnownShortOrPositional(token);
	state.targetPositional = recordPositional(state.targetPositional, token);
	return index + 1;
}

function stepAt(argv: readonly string[], index: number, state: ParseState, allowed: ReadonlySet<string>): number {
	const token = argv[index];
	return token === undefined ? argv.length : stepToken(token, argv[index + 1], index, state, allowed);
}

function parseSubcommandArgs(argv: readonly string[], allowed: ReadonlySet<string>): ParsedSubcommandArgs {
	const state: ParseState = { flags: new Map<string, string>(), targetPositional: undefined };
	let index = 0;
	while (index < argv.length) {
		index = stepAt(argv, index, state, allowed);
	}
	return { flags: state.flags, targetPositional: state.targetPositional };
}

function targetDirOf(parsed: ParsedSubcommandArgs, fallback: string): string {
	return resolve(firstDefined([parsed.flags.get("target"), parsed.targetPositional], fallback));
}

function readTextIfPresent(path: string): string | undefined {
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function tryParseJson(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function sidecarEnvOf(value: unknown): { readonly PETRUS_SOCKET?: string } | undefined {
	const parsed = sidecarSocketSchema.validate(value);
	return parsed.ok ? parsed.value.env : undefined;
}

function socketFromEnv(env: { readonly PETRUS_SOCKET?: string } | undefined): string | undefined {
	return env?.PETRUS_SOCKET;
}

function readSidecarSocket(pluginDir: string): string | undefined {
	const raw = readTextIfPresent(join(pluginDir, "sidecars", "petrus", "sidecar.json"));
	return raw === undefined ? undefined : socketFromEnv(sidecarEnvOf(tryParseJson(raw)));
}

async function install(argv: readonly string[]): Promise<number> {
	const parsed = parseSubcommandArgs(argv, INSTALL_FLAGS);
	const paths = defaultAntigravityPaths(homedir());
	const target = targetDirOf(parsed, paths.pluginDir);
	const socketPath = firstDefined([parsed.flags.get("socket"), process.env.PETRUS_SOCKET], paths.socketPath);
	const alertsPath = firstDefined([parsed.flags.get("alerts"), process.env.PETRUS_ALERTS], paths.alertsPath);
	const files = await writeAntigravityPlugin(target, {
		packageDir: join(import.meta.dirname, ".."),
		socketPath,
		alertsPath,
		nodeExecutable: process.execPath,
		workspaceUris: list(parsed.flags.get("workspace")),
		accessGrants: list(parsed.flags.get("grant")),
		...autoStartOption(parsed.flags.get("mcp-auto-start")),
	});
	process.stdout.write(`${JSON.stringify({ installed: target, files }, null, 2)}\n`);
	return 0;
}

async function doctor(argv: readonly string[]): Promise<number> {
	const parsed = parseSubcommandArgs(argv, DOCTOR_FLAGS);
	const defaults = defaultAntigravityPaths(homedir());
	const pluginDir = targetDirOf(parsed, defaults.pluginDir);
	const socketPath = firstDefined(
		[parsed.flags.get("socket"), process.env.PETRUS_SOCKET, readSidecarSocket(pluginDir)],
		defaults.socketPath,
	);
	const configPath = resolve(firstDefined([parsed.flags.get("config")], defaults.configPath));
	const paths = { ...defaults, pluginDir, configPath, socketPath };
	const client = createPetrusClient({ socketPath: paths.socketPath });
	const report = await runAntigravityDoctor({
		paths,
		readFile: readTextIfPresent,
		fileExists: existsSync,
		listDir: (path) => (existsSync(path) ? readdirSync(path) : []),
		environment: readAntigravityEnvironment(process.env),
		probe: async () => {
			await client.health();
			return true;
		},
	});
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	return report.ok ? 0 : 1;
}

const subcommands: Readonly<Record<string, (argv: readonly string[]) => Promise<number>>> = {
	install,
	doctor,
};

/** Installs the Petrus plugin into Antigravity, or checks an installed one. */
export async function main(argv: readonly string[]): Promise<number> {
	const handler = subcommands[String(argv[0])];
	if (handler !== undefined) {
		return handler(argv.slice(1));
	}
	process.stderr.write(usage);
	return 2;
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exit(code);
		},
		(error: unknown) => {
			process.stderr.write(`petrus-antigravity: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(1);
		},
	);
}
