import type { Schema, Static } from "@earendil-works/pi-schema";
import { compile } from "@earendil-works/pi-schema";

/**
 * Parses JSON text and checks its shape. Parsed input is untrusted until the schema accepts it.
 * Nothing is removed or converted: an object that the schema opens keeps the properties that it does not name,
 * and a caller that compares a value copies the fields that it declared.
 */
export function parseJson<TShape extends Schema>(text: string, schema: TShape): Static<TShape> {
	const parsed = compile(schema).validate(JSON.parse(text));
	if (parsed.ok) {
		return parsed.value;
	}
	const problems = parsed.errors.map((error) => `"${error.path}" ${error.message}`);
	throw new TypeError(`JSON does not match the schema: ${problems.join("; ")}`);
}
