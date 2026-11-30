/** What a line of the terminal says of a thrown value: the message of an `Error`, or the value as a string. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
