/** The most characters of a remote answer or a command's stderr that an error message repeats. */
const MAX_DETAIL_CHARS = 300;

/**
 * Removes every secret from a text before it enters an error message or a log line, and cuts it to a
 * bounded length. A secret shorter than 4 characters is not replaced: it would mask ordinary words.
 */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
	const redacted = secrets.reduce<string>(
		(current, secret) =>
			secret !== undefined && secret.length >= 4 ? current.split(secret).join("[redacted]") : current,
		text,
	);
	const trimmed = redacted.trim();
	return trimmed.length > MAX_DETAIL_CHARS ? `${trimmed.slice(0, MAX_DETAIL_CHARS)}…` : trimmed;
}

/** The message of a thrown value, for an error that wraps it. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
