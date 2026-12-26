import { readFileSync } from "node:fs";

export function readHostFile(path) {
	return readFileSync(path, "utf8");
}
