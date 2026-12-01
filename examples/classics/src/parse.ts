import type { Validator } from "@earendil-works/pi-schema";

/** The value, when the validator accepts it. Else it throws a TypeError that lists the problems. */
export function parse<T>(validator: Validator<T>, value: unknown): T {
	if (validator.check(value)) return value;
	throw new TypeError(`the value does not match its schema: ${JSON.stringify(validator.errors(value))}`);
}
