import type { Binding, Token } from "@petrus/petri-net";

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const placeholder = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/**
 * Replaces `{{var}}` and `{{var.field}}` placeholders in `template` using values from `binding`.
 * Unknown paths are left unchanged so literal mustache text stays intact.
 */
export function renderTemplate(template: string, binding: Binding): string {
	return template.replace(placeholder, (match, path: string) => {
		const resolved = lookupPath(binding, path.split("."));
		return resolved === undefined ? match : formatToken(resolved);
	});
}

function lookupPath(root: Token, segments: readonly string[]): Token | undefined {
	let current: Token | undefined = root;
	for (const segment of segments) {
		current = stepSegment(current, segment);
		if (current === undefined) {
			return undefined;
		}
	}
	return current;
}

function stepSegment(current: Token, segment: string): Token | undefined {
	if (forbiddenKeys.has(segment) || !isRecord(current) || !Object.hasOwn(current, segment)) {
		return undefined;
	}
	return current[segment];
}

function formatToken(token: Token): string {
	if (typeof token === "string") {
		return token;
	}
	return typeof token === "object" && token !== null ? JSON.stringify(token) : String(token);
}

function isRecord(token: Token): token is Readonly<Record<string, Token>> {
	return typeof token === "object" && token !== null && !Array.isArray(token);
}
