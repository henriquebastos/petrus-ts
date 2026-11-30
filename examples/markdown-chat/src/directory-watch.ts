import { watch } from "node:fs";

/**
 * Watches a directory. `onChange` gets the name of each entry that was written, renamed or removed, or `null` when
 * the system gives no name. `onError` gets the error of a watch that broke. The function it returns ends the watch.
 */
export type Watch = (
	directory: string,
	onChange: (name: string | null) => void,
	onError: (error: unknown) => void,
) => () => void;

/**
 * The watch of the operating system. The host watches the directory and not the file, because an editor and the
 * host both save by renaming a new file over the old one, and a watch on the old file ends there.
 */
export const watchDirectory: Watch = (directory, onChange, onError) => {
	const watcher = watch(directory, (_event, name) => {
		onChange(name);
	});
	watcher.on("error", onError);
	return () => {
		watcher.close();
	};
};
