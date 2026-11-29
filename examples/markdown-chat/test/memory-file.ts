import type { ChatFile } from "../src/net.ts";

/** The chat file in memory, with the user's side of it. It outlives a process, as a file on a disk does. */
export type MemoryFile = ChatFile<number> & {
	/** The text of the file now; the empty text while the file is missing. */
	readonly text: () => string;
	/** The user saves the file with this text. */
	readonly save: (text: string) => void;
	/** How many times a handler wrote the file. */
	readonly writes: () => number;
};

/** A file with `initial` as its text, or a missing file. Its version counts its saves and writes. */
export function memoryFile(initial?: string): MemoryFile {
	let text = initial;
	let version = 0;
	let writes = 0;
	const change = (next: string): void => {
		text = next;
		version += 1;
	};
	return {
		read: () => Promise.resolve({ text: text ?? "", version }),
		write: (next, readAt) => {
			if (readAt !== version) {
				return Promise.resolve("changed");
			}
			change(next);
			writes += 1;
			return Promise.resolve("written");
		},
		text: () => text ?? "",
		save: change,
		writes: () => writes,
	};
}
