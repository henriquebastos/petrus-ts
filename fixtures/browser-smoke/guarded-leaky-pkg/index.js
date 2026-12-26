export function loadFs() {
	try {
		return require("node:fs");
	} catch {
		return undefined;
	}
}
