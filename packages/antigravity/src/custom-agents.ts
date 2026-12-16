import type { Schema } from "@earendil-works/pi-schema";
import { arr, bool, compile, lit, obj, opt, str, union } from "@earendil-works/pi-schema";

/**
 * Tool names that Antigravity maps for Custom Agents. A misspelled or unmapped name in an agent's `tools` can hang
 * its subagent process (a known Antigravity issue), so `validateCustomAgentFrontmatter` accepts only these and the
 * names a caller adds.
 */
export const KNOWN_ANTIGRAVITY_TOOLS: readonly string[] = [
	"ask_question",
	"define_subagent",
	"edit_file",
	"invoke_subagent",
	"manage_task",
	"read_file",
	"run_command",
	"schedule",
	"search_web",
	"send_message",
	"update_focus",
	"update_steps",
	"write_file",
];

/** The frontmatter of an Antigravity Custom Agent, after validation. */
export type CustomAgentFrontmatter = {
	readonly name: string;
	readonly description: string;
	readonly tools?: readonly string[];
	readonly excludeDefaultComponents?: boolean;
	readonly mainAgent?: boolean;
	readonly subagent?: boolean;
	readonly model?: "inherit" | "flash" | "pro";
	readonly commandExecutionPolicy?: "off" | "auto" | "eager" | "sandbox";
	readonly skills?: readonly string[];
	readonly plugins?: readonly string[];
	readonly rules?: readonly string[];
	readonly agents?: readonly string[];
	readonly hooks?: readonly string[];
};

/** The outcome of validating a Custom Agent: its frontmatter, or every problem found. */
export type CustomAgentValidation =
	| { readonly ok: true; readonly frontmatter: CustomAgentFrontmatter }
	| { readonly ok: false; readonly problems: readonly string[] };

const pathList = opt(arr(str({ minLength: 1 })));
const frontmatterSchema: Schema<CustomAgentFrontmatter> = obj({
	name: str({ minLength: 1, pattern: "^[a-z0-9][a-z0-9_-]*$" }),
	description: str({ minLength: 1 }),
	tools: opt(arr(str({ minLength: 1 }))),
	excludeDefaultComponents: opt(bool()),
	mainAgent: opt(bool()),
	subagent: opt(bool()),
	model: opt(union([lit("inherit"), lit("flash"), lit("pro")])),
	commandExecutionPolicy: opt(union([lit("off"), lit("auto"), lit("eager"), lit("sandbox")])),
	skills: pathList,
	plugins: pathList,
	rules: pathList,
	agents: pathList,
	hooks: pathList,
});
const validateFrontmatter = compile(frontmatterSchema);

type YamlValue = string | boolean | readonly string[];

/**
 * Validates the YAML frontmatter of a Custom Agent Markdown file: the fields and their types (a closed schema, so
 * a misspelled key is a problem), the enums of `model` and `commandExecutionPolicy`, and every `tools` entry
 * against `KNOWN_ANTIGRAVITY_TOOLS` plus `extraTools`. It reads the YAML subset that agent files use: scalars,
 * quoted strings, booleans, folded or literal blocks (`>-`, `|`) and lists (`- item` lines or `[a, b]`).
 */
export function validateCustomAgentFrontmatter(
	markdown: string,
	options: { readonly extraTools?: readonly string[] } = {},
): CustomAgentValidation {
	const block = frontmatterBlock(markdown);
	if (block === undefined) {
		return { ok: false, problems: ["the file does not start with a --- frontmatter block"] };
	}
	const parsed = validateFrontmatter.validate(parseYamlSubset(block));
	if (!parsed.ok) {
		return { ok: false, problems: parsed.errors.map((error) => `"${error.path}" ${error.message}`) };
	}
	const unknownTools = unknownToolsOf(parsed.value.tools, options.extraTools);
	return unknownTools.length === 0
		? { ok: true, frontmatter: parsed.value }
		: { ok: false, problems: unknownTools.map((tool) => `tool "${tool}" is not a known Antigravity tool`) };
}

function unknownToolsOf(tools: readonly string[] = [], extraTools: readonly string[] = []): readonly string[] {
	const allowed = new Set([...KNOWN_ANTIGRAVITY_TOOLS, ...extraTools]);
	return tools.filter((tool) => !allowed.has(tool));
}

function frontmatterBlock(markdown: string): readonly string[] | undefined {
	const lines = markdown.replaceAll("\r\n", "\n").split("\n");
	if (lines[0]?.trim() !== "---") {
		return undefined;
	}
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	return end > 0 ? lines.slice(1, end) : undefined;
}

/** Parses the YAML subset of agent frontmatter into keys and values. */
function parseYamlSubset(lines: readonly string[]): Readonly<Record<string, YamlValue>> {
	const result: Record<string, YamlValue> = {};
	let index = 0;
	while (index < lines.length) {
		const entry = keyOf(lines[index]);
		index += 1;
		if (entry === undefined) {
			continue;
		}
		const nested = continuationLines(lines, index, entry.inline.trim() === "");
		index += nested.length;
		result[entry.key] = valueOf(entry.inline, nested);
	}
	return result;
}

function keyOf(line: string | undefined): { readonly key: string; readonly inline: string } | undefined {
	const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line ?? "");
	return match === null ? undefined : { key: match[1] ?? "", inline: match[2] ?? "" };
}

function continuationLines(lines: readonly string[], start: number, allowColumnZeroList: boolean): readonly string[] {
	const end = lines.findIndex((line, index) => index >= start && !isContinuationLine(line, allowColumnZeroList));
	return lines.slice(start, end === -1 ? lines.length : end);
}

function isContinuationLine(line: string, allowColumnZeroList: boolean): boolean {
	const trimmed = line.trim();
	if (trimmed === "" || /^\s/.test(line)) {
		return true;
	}
	return allowColumnZeroList && (trimmed.startsWith("#") || /^-\s+/.test(line));
}

const blockStyles = new Set([">", ">-", "|", "|-"]);

function valueOf(inline: string, nested: readonly string[]): YamlValue {
	const text = inline.trim();
	if (blockStyles.has(text)) {
		const parts = nested.map((line) => line.trim());
		return text.startsWith(">") ? parts.filter((part) => part !== "").join(" ") : parts.join("\n");
	}
	return text === "" ? nested.flatMap((line) => listItem(line)) : scalarOrList(text);
}

function listItem(line: string): readonly string[] {
	const match = /^\s*-\s+(.*)$/.exec(line);
	return match === null ? [] : [unquote(match[1] ?? "")];
}

function scalarOrList(text: string): YamlValue {
	if (text.startsWith("[") && text.endsWith("]")) {
		return text
			.slice(1, -1)
			.split(",")
			.map((part) => unquote(part))
			.filter((part) => part !== "");
	}
	if (text === "true" || text === "false") {
		return text === "true";
	}
	return unquote(text);
}

function unquote(text: string): string {
	const trimmed = text.trim();
	const quoted = /^(["'])(.*)\1$/.exec(trimmed);
	return quoted === null ? trimmed : (quoted[2] ?? "");
}
