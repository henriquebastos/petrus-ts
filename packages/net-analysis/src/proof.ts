/** A check could not decide: the search stopped before it found every reachable marking. */
export type Unknown = { readonly status: "unknown"; readonly reason: string };
