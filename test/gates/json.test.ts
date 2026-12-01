import { obj, str } from "@earendil-works/pi-schema";
import { expect, test } from "vitest";
import { parseJson } from "../../scripts/json.ts";

const text = '{"name":"petrus","version":"1.0.0"}';

test("parseJson keeps the properties that an open object does not name", () => {
	expect(parseJson(text, obj({ name: str() }, { open: true }))).toStrictEqual({ name: "petrus", version: "1.0.0" });
});

test("parseJson rejects a property that a closed object does not name, and names its path", () => {
	expect(() => parseJson(text, obj({ name: str() }))).toThrow(
		'JSON does not match the schema: "/version" unknown field',
	);
});
