type Access<H, T> = {
	readonly restore: (owner: H, load: () => Promise<T>) => Promise<void>;
	readonly read: () => Promise<T>;
};

/** Readers join this harness's restoration. A retry replaces the failed attempt for all later calls. */
export function sessionAccess<H extends object, T>(current: () => H | undefined): Access<H, T> {
	let active: { readonly owner: H; readonly result: Promise<T> } | undefined;
	function requireCurrent(entry: typeof active): asserts entry is NonNullable<typeof active> {
		if (!entry || entry !== active || entry.owner !== current()) throw new Error("Workflow session unavailable");
	}
	return {
		async restore(owner, load) {
			const result = load();
			active = { owner, result };
			await result;
		},
		async read() {
			const entry = active;
			requireCurrent(entry);
			const result = await entry.result;
			requireCurrent(entry);
			return result;
		},
	};
}
