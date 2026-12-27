import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema } from "@earendil-works/pi-schema";
import { arr, bool, compile, int, map, nul, num, obj, opt, recursive, str, union } from "@earendil-works/pi-schema";
import type { Result } from "@petrus/petri-net";

/** Declarative driver binding for one `handler [...]` transition in a workflow manifest. */
export type DeclarativeDriverBinding = {
	readonly driver: string;
	readonly config: Readonly<Record<string, JsonValue>>;
};

/** Declarative edge ingress sensor binding in a workflow manifest targeting a named source transition. */
export type DeclarativeIngressBinding = {
	readonly id: string;
	readonly kind: string;
	readonly source: string;
	readonly config: Readonly<Record<string, JsonValue>>;
	readonly instanceId?: string;
};

/** Validated workflow manifest binding a `.pnet` workflow to drivers and ingress sensors. */
export type WorkflowManifest = {
	readonly workflowId: string;
	readonly net?: string;
	readonly startLimit?: number;
	readonly bindings: Readonly<Record<string, DeclarativeDriverBinding>>;
	readonly ingress?: readonly DeclarativeIngressBinding[];
};

const jsonValueSchema: Schema<JsonValue> = recursive("ManifestJsonValue", (self) =>
	union([nul(), bool(), num(), str(), arr(self), map(self)]),
);

const jsonRecordSchema: Schema<Record<string, JsonValue>> = map(jsonValueSchema);

const driverBindingSchema: Schema<DeclarativeDriverBinding> = obj({
	driver: str({ minLength: 1 }),
	config: jsonRecordSchema,
});

const ingressBindingSchema: Schema<DeclarativeIngressBinding> = obj({
	id: str({ minLength: 1 }),
	kind: str({ minLength: 1 }),
	source: str({ minLength: 1 }),
	config: jsonRecordSchema,
	instanceId: opt(str({ minLength: 1 })),
});

/** Closed `pi-schema` schema validating a declarative workflow manifest. */
export const workflowManifestSchema: Schema<WorkflowManifest> = obj({
	workflowId: str({ minLength: 1 }),
	net: opt(str({ minLength: 1 })),
	startLimit: opt(int({ minimum: 0 })),
	bindings: map(driverBindingSchema),
	ingress: opt(arr(ingressBindingSchema)),
});

const compiledManifestSchema = compile(workflowManifestSchema);

type MutableTable = Record<string, JsonValue>;

/**
 * Parses and validates a declarative workflow manifest from JSON or minimal TOML.
 * Format auto-detects JSON when the trimmed text starts with `{`; otherwise parses TOML.
 */
export function parseWorkflowManifest(text: string, format?: "json" | "toml"): Result<WorkflowManifest, string> {
	const effective = format ?? detectFormat(text);
	const raw = effective === "json" ? parseJsonText(text) : parseMinimalToml(text);
	if (!raw.ok) {
		return raw;
	}
	const validated = compiledManifestSchema.validate(raw.value);
	if (!validated.ok) {
		return { ok: false, error: `invalid workflow manifest: ${validated.errors.map((e) => e.message).join("; ")}` };
	}
	return { ok: true, value: validated.value };
}

function detectFormat(text: string): "json" | "toml" {
	return text.trimStart().startsWith("{") ? "json" : "toml";
}

function parseJsonText(text: string): Result<unknown, string> {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch (error) {
		return { ok: false, error: `invalid JSON manifest: ${error instanceof Error ? error.message : String(error)}` };
	}
}

/**
 * Parses a minimal TOML subset (tables `[a.b]`, array-of-tables `[[ingress]]`, key/value pairs,
 * strings, booleans, numbers, inline arrays, inline tables, and `#` comments) into plain JSON data.
 */
export function parseMinimalToml(source: string): Result<Readonly<Record<string, JsonValue>>, string> {
	const root: MutableTable = {};
	let current: MutableTable = root;
	const lines = source.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const cleaned = stripComment(lines[index] ?? "").trim();
		if (cleaned === "") {
			continue;
		}
		const step = applyTomlLine(root, current, cleaned, index + 1);
		if (!step.ok) {
			return step;
		}
		current = step.value;
	}
	return { ok: true, value: root };
}

function applyTomlLine(
	root: MutableTable,
	current: MutableTable,
	line: string,
	lineNumber: number,
): Result<MutableTable, string> {
	if (line.startsWith("[[") && line.endsWith("]]")) {
		return enterArrayTable(root, line.slice(2, -2).trim(), lineNumber);
	}
	if (line.startsWith("[") && line.endsWith("]")) {
		return enterTable(root, line.slice(1, -1).trim(), lineNumber);
	}
	return assignKeyValue(current, line, lineNumber);
}

function enterArrayTable(root: MutableTable, header: string, line: number): Result<MutableTable, string> {
	const parts = splitDottedKey(header);
	if (parts.length === 0) {
		return { ok: false, error: `TOML line ${String(line)}: empty array table header` };
	}
	const parent = descendTables(root, parts.slice(0, -1), line);
	if (!parent.ok) {
		return parent;
	}
	return appendArrayTable(parent.value, parts.at(-1) ?? "", line);
}

function appendArrayTable(parent: MutableTable, key: string, line: number): Result<MutableTable, string> {
	const existing = parent[key];
	if (existing !== undefined && !Array.isArray(existing)) {
		return { ok: false, error: `TOML line ${String(line)}: ${key} is not an array of tables` };
	}
	const next: MutableTable = {};
	const list = existing ?? [];
	list.push(next);
	parent[key] = list;
	return { ok: true, value: next };
}

function enterTable(root: MutableTable, header: string, line: number): Result<MutableTable, string> {
	const parts = splitDottedKey(header);
	if (parts.length === 0) {
		return { ok: false, error: `TOML line ${String(line)}: empty table header` };
	}
	return descendTables(root, parts, line);
}

function descendTables(root: MutableTable, parts: readonly string[], line: number): Result<MutableTable, string> {
	let cursor: MutableTable = root;
	for (const part of parts) {
		const next = stepIntoTable(cursor, part, line);
		if (!next.ok) {
			return next;
		}
		cursor = next.value;
	}
	return { ok: true, value: cursor };
}

function stepIntoTable(table: MutableTable, key: string, line: number): Result<MutableTable, string> {
	const existing = table[key];
	if (existing === undefined) {
		const created: MutableTable = {};
		table[key] = created;
		return { ok: true, value: created };
	}
	if (Array.isArray(existing)) {
		return lastTableInArray(existing, key, line);
	}
	if (isPlainRecord(existing)) {
		return { ok: true, value: existing };
	}
	return { ok: false, error: `TOML line ${String(line)}: ${key} is already a scalar value` };
}

function lastTableInArray(list: readonly JsonValue[], key: string, line: number): Result<MutableTable, string> {
	const tail = list.at(-1);
	if (tail !== undefined && isPlainRecord(tail)) {
		return { ok: true, value: tail };
	}
	return { ok: false, error: `TOML line ${String(line)}: ${key} array has no table entry` };
}

function assignKeyValue(target: MutableTable, line: string, lineNumber: number): Result<MutableTable, string> {
	const eq = findTopLevelChar(line, "=");
	if (eq <= 0) {
		return { ok: false, error: `TOML line ${String(lineNumber)}: expected key = value` };
	}
	const parts = splitDottedKey(line.slice(0, eq).trim());
	if (parts.length === 0) {
		return { ok: false, error: `TOML line ${String(lineNumber)}: empty key` };
	}
	return writeParsedValue(target, parts, line.slice(eq + 1).trim(), lineNumber);
}

function writeParsedValue(
	target: MutableTable,
	parts: readonly string[],
	rawValue: string,
	lineNumber: number,
): Result<MutableTable, string> {
	const parsed = parseTomlValue(rawValue, lineNumber);
	if (!parsed.ok) {
		return parsed;
	}
	const owner = descendTables(target, parts.slice(0, -1), lineNumber);
	if (!owner.ok) {
		return owner;
	}
	owner.value[parts.at(-1) ?? ""] = parsed.value;
	return { ok: true, value: target };
}

function parseTomlValue(raw: string, line: number): Result<JsonValue, string> {
	const quoted = parseQuotedOrContainer(raw, line);
	return quoted ?? parseTomlPrimitive(raw, line);
}

function parseQuotedOrContainer(raw: string, line: number): Result<JsonValue, string> | undefined {
	if (isWrapped(raw, '"', '"')) {
		return parseDoubleQuoted(raw, line);
	}
	if (isWrapped(raw, "'", "'")) {
		return { ok: true, value: raw.slice(1, -1) };
	}
	return parseTomlContainer(raw, line);
}

function parseTomlContainer(raw: string, line: number): Result<JsonValue, string> | undefined {
	if (isWrapped(raw, "[", "]")) {
		return parseTomlArray(raw.slice(1, -1), line);
	}
	if (isWrapped(raw, "{", "}")) {
		return parseInlineTable(raw.slice(1, -1), line);
	}
	return undefined;
}

function isWrapped(raw: string, open: string, close: string): boolean {
	return raw.length >= 2 && raw.startsWith(open) && raw.endsWith(close);
}

function parseDoubleQuoted(raw: string, line: number): Result<string, string> {
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "string"
			? { ok: true, value: parsed }
			: { ok: false, error: `TOML line ${String(line)}: invalid string literal` };
	} catch {
		return { ok: false, error: `TOML line ${String(line)}: invalid string literal` };
	}
}

function parseTomlPrimitive(raw: string, line: number): Result<JsonValue, string> {
	if (raw === "true") {
		return { ok: true, value: true };
	}
	if (raw === "false") {
		return { ok: true, value: false };
	}
	const normalized = raw.replaceAll("_", "");
	if (/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) {
		return { ok: true, value: Number(normalized) };
	}
	return { ok: false, error: `TOML line ${String(line)}: unsupported value "${raw}"` };
}

function parseTomlArray(inner: string, line: number): Result<JsonValue[], string> {
	const items = splitTopLevel(inner, ",");
	const result: JsonValue[] = [];
	for (const item of items) {
		const trimmed = item.trim();
		if (trimmed === "") {
			continue;
		}
		const parsed = parseTomlValue(trimmed, line);
		if (!parsed.ok) {
			return parsed;
		}
		result.push(parsed.value);
	}
	return { ok: true, value: result };
}

function parseInlineTable(inner: string, line: number): Result<MutableTable, string> {
	const table: MutableTable = {};
	for (const entry of splitTopLevel(inner, ",")) {
		const trimmed = entry.trim();
		if (trimmed === "") {
			continue;
		}
		const step = assignKeyValue(table, trimmed, line);
		if (!step.ok) {
			return step;
		}
	}
	return { ok: true, value: table };
}

function splitDottedKey(raw: string): readonly string[] {
	return splitTopLevel(raw, ".")
		.map((part) => unquoteKey(part.trim()))
		.filter((part) => part !== "");
}

function unquoteKey(part: string): string {
	if ((part.startsWith('"') && part.endsWith('"')) || (part.startsWith("'") && part.endsWith("'"))) {
		return part.slice(1, -1);
	}
	return part;
}

function stripComment(line: string): string {
	const hash = findTopLevelChar(line, "#");
	return hash === -1 ? line : line.slice(0, hash);
}

type ScanState = {
	quote: '"' | "'" | undefined;
	escaped: boolean;
	depth: number;
};

function advanceScan(state: ScanState, char: string): void {
	if (state.quote !== undefined) {
		advanceQuoted(state, char);
		return;
	}
	advanceUnquoted(state, char);
}

function advanceQuoted(state: ScanState, char: string): void {
	if (state.escaped) {
		state.escaped = false;
		return;
	}
	if (char === "\\" && state.quote === '"') {
		state.escaped = true;
		return;
	}
	if (char === state.quote) {
		state.quote = undefined;
	}
}

function advanceUnquoted(state: ScanState, char: string): void {
	if (char === '"' || char === "'") {
		state.quote = char;
		return;
	}
	state.depth = adjustDepth(state.depth, char);
}

function adjustDepth(depth: number, char: string): number {
	if (char === "[" || char === "{") {
		return depth + 1;
	}
	if (char === "]" || char === "}") {
		return Math.max(0, depth - 1);
	}
	return depth;
}

function isTopLevelMatch(state: ScanState, char: string, target: string): boolean {
	return state.quote === undefined && state.depth === 0 && char === target;
}

function findTopLevelChar(text: string, target: string): number {
	const state: ScanState = { quote: undefined, escaped: false, depth: 0 };
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i] ?? "";
		if (isTopLevelMatch(state, char, target)) {
			return i;
		}
		advanceScan(state, char);
	}
	return -1;
}

function splitTopLevel(text: string, separator: string): readonly string[] {
	const parts: string[] = [];
	const state: ScanState = { quote: undefined, escaped: false, depth: 0 };
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i] ?? "";
		if (isTopLevelMatch(state, char, separator)) {
			parts.push(text.slice(start, i));
			start = i + 1;
			continue;
		}
		advanceScan(state, char);
	}
	parts.push(text.slice(start));
	return parts;
}

function isPlainRecord(value: JsonValue): value is MutableTable {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
