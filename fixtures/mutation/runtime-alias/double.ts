// Only a drivers test calls this, through `@petrus/runtime`. Its mutant is Killed only if that import loads the mutated copy.
export function double(count: number): number {
	return count * 2;
}
