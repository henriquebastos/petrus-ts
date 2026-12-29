import type { Context, defineFacet, JsonValue } from "@earendil-works/pi-roam/v1";
import { allow, constant, deny, forbidden } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { compile, int, lit, obj, str, union } from "@earendil-works/pi-schema";
import { isCurrent } from "../src/sharing-policy.ts";
import { RunOwner } from "../sharing.ts";

type Runs = {
	readonly accepts: (run: string, transition: string, ctx: Context) => Promise<boolean>;
	readonly inspect: (run: string, ctx: Context) => Promise<string>;
	readonly deliver: (
		run: string,
		request: string,
		transition: string,
		variant: string,
		value: JsonValue,
		ctx: Context,
	) => Promise<string>;
};
const snapshot = compile(obj({ used: int(), limit: int(), status: str() }, { open: true }));
const delivery = compile(obj({ status: union([lit("applied"), lit("repeated")]) }, { open: true }));

/** Whitelist progress fields before any data leaves the worker. */
export function progress(json: string): { readonly status: string; readonly used: number; readonly limit: number } {
	const value: unknown = JSON.parse(json);
	if (!snapshot.check(value)) throw forbidden("Run unavailable");
	const { used, limit, status } = value;
	return { used, limit, status };
}

/** Share only a confirmed receipt. */
export function deliveryStatus(json: string): "applied" | "repeated" {
	const value: unknown = JSON.parse(json);
	if (!delivery.check(value)) throw forbidden("Arrival unavailable");
	return value.status;
}

/** Serve only calls for the worker that was live when the broker checked access. */
export function serveSharing(host: Parameters<Parameters<typeof defineFacet>[0]>[0], runs: Runs): void {
	host.serve(
		RunOwner,
		({ session, incarnation }, _principal, _admitted, self) => {
			const worker = self.registry(WorkerRuntime);
			function live(): Runs {
				const current = worker.value;
				if (!isCurrent(current, session, incarnation)) throw forbidden("Run unavailable");
				return runs;
			}
			return {
				accepts: ({ run, transition }, ctx) => live().accepts(run, transition, ctx),
				inspect: async ({ run }, ctx) => progress(await live().inspect(run, ctx)),
				deliver: async ({ run, request, transition }, ctx) =>
					deliveryStatus(await live().deliver(run, request, transition, "done", null, ctx)),
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "server" ? allow({}) : deny("Only the server may route a shared run")),
		},
	);
}
