import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ChatFile } from "./net.ts";

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The value of a call on the file, or `undefined` when the file is missing. */
async function unlessMissing<T>(call: Promise<T>): Promise<T | undefined> {
	try {
		return await call;
	} catch (error) {
		if (isMissing(error)) {
			return undefined;
		}
		throw error;
	}
}

/**
 * Decodes with no replacement: bytes that are not UTF-8 throw. A text with U+FFFD in their place would go back to
 * the file at the next write, over what the user wrote. The byte order mark stays in the text, so a write puts it
 * back.
 */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text of the bytes of the file. It throws, and names the file, when they are not valid UTF-8. */
function decoded(path: string, bytes: Uint8Array): string {
	try {
		return utf8.decode(bytes);
	} catch (error) {
		throw new Error(`${path} is not valid UTF-8; save it as UTF-8 to go on`, { cause: error });
	}
}

/**
 * The temporary file of a write, in the directory of the file, so that the rename stays on one file system. Its
 * name is fixed: a write of a new process writes over the leftover of a dead one.
 */
export function temporaryPath(path: string): string {
	return join(dirname(path), `.${basename(path)}.petrus.tmp`);
}

/**
 * Creates the file, empty, and its directory, when they are missing. A file that is there stays as it is. It opens
 * the file to read and to append, so it throws for a path that cannot be a chat file: a directory, a file that the
 * process may not read or write, a path below a file.
 */
export async function createIfMissing(path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const file = await open(path, "a+");
	await file.close();
}

/**
 * Writes the temporary file of a write, ready for the rename: flushed, and with the permissions of the file, as
 * the rename puts a new file in the place of the old one.
 */
async function prepare(temporary: string, path: string, text: string): Promise<void> {
	const old = await unlessMissing(stat(path));
	await writeFile(temporary, text, { flush: true });
	if (old !== undefined) {
		await chmod(temporary, old.mode);
	}
}

/**
 * The chat file on a disk. The version of a read is the text itself, so a write is refused exactly when the file
 * holds another text than the one the reply was computed from, whatever its times say.
 *
 * A write goes to a temporary file that is renamed over the file, so an editor never reads half a file. The
 * temporary file is ready before the version is checked, so only one read and the rename lie between the check
 * and the new file. A save by the user in that window is still lost, and nothing closes it.
 *
 * A file that is not valid UTF-8 has no text: a read throws, and so does a write, at its check of the version. So
 * no write replaces bytes that could not be decoded, and that write leaves no temporary file either.
 */
export function diskFile(path: string): ChatFile<string> {
	const text = async (): Promise<string> => {
		const bytes = await unlessMissing(readFile(path));
		return bytes === undefined ? "" : decoded(path, bytes);
	};
	return {
		read: async () => {
			const read = await text();
			return { text: read, version: read };
		},
		write: async (next, version) => {
			const temporary = temporaryPath(path);
			await prepare(temporary, path, next);
			try {
				if ((await text()) !== version) {
					return "changed";
				}
				await rename(temporary, path);
				return "written";
			} finally {
				// The rename takes the temporary file away. A write that is refused, or whose check throws, removes it here.
				await rm(temporary, { force: true });
			}
		},
	};
}
