/** Writes the `at` of a frame or a note for a reader. The host knows what its clock counts. */
export type ClockText = (at: number) => string;

/** A logical clock reading: the clock of a recording counts ticks, not milliseconds. */
export const tickText: ClockText = (at) => `t${String(at)}`;
