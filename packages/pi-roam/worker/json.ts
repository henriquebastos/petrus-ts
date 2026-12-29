import type { JsonValue } from "@earendil-works/pi-roam/v1";
import { arr, bool, map, nul, num, recursive, str, union } from "@earendil-works/pi-schema";

/** JSON data at both the conversation tool boundary and the nested sandbox boundary. */
export const jsonValue = recursive<JsonValue>("JsonValue", (value) =>
	union([nul(), bool(), num(), str(), arr(value), map(value)]),
);
