import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { PetrusClient, PetrusClientTarget, PetrusHost, SetTimer } from "@petrus/host";
import { dispatchHostRpc } from "@petrus/host";
import { waitAtMost } from "./bounded-wait.ts";

/** The part of a Petrus client that the MCP server and the Stop hook use. */
export type PetrusCaller = Pick<PetrusClient, "call">;

/** The seams of `connectToPetrus`. */
export type ConnectOptions = {
	/** The Unix socket of the running Petrus sidecar or daemon. */
	readonly socketPath: string;
	/** Creates a client; `createPetrusClient` of `@petrus/host` in production. */
	readonly createClient: (target: PetrusClientTarget) => PetrusClient;
	readonly setTimer: SetTimer;
	/** How long the health probe may take (default 1000 ms). */
	readonly timeoutMs?: number;
	/** Opens a host in this process when no sidecar answers, as outside the Antigravity App. */
	readonly openLocalHost?: () => Promise<PetrusHost>;
};

/** The default time the health probe of the sidecar may take. */
export const CONNECT_TIMEOUT_MS = 1000;

/**
 * Connects to the Petrus host. It probes the sidecar's socket with `health`; when no answer comes in time it
 * opens a local host if `openLocalHost` is given, and otherwise fails with an error that says how to start one.
 */
export async function connectToPetrus(options: ConnectOptions): Promise<PetrusCaller> {
	const client = options.createClient({ socketPath: options.socketPath });
	const probe = await waitAtMost(client.health(), options.setTimer, options.timeoutMs ?? CONNECT_TIMEOUT_MS);
	if (probe.kind === "value") {
		return client;
	}
	if (options.openLocalHost !== undefined) {
		return inProcessCaller(await options.openLocalHost());
	}
	throw new Error(
		`No Petrus host answers at ${options.socketPath}. Enable the Petrus sidecar in Antigravity ` +
			`(Customizations > Petrus) or run "petrus daemon --socket ${options.socketPath}".`,
	);
}

/**
 * Connects on the first call and keeps the connection. A failed connection is forgotten, so the next call tries
 * again: the sidecar may start after the MCP server.
 */
export function lazyCaller(connect: () => Promise<PetrusCaller>): () => Promise<PetrusCaller> {
	let connection: Promise<PetrusCaller> | undefined;
	return () => {
		const current = connection ?? connect();
		connection = current;
		current.catch(() => {
			if (connection === current) {
				connection = undefined;
			}
		});
		return current;
	};
}

/** A caller that runs each request on a host in this process, through the same dispatcher as the sidecar. */
export function inProcessCaller(host: PetrusHost): PetrusCaller {
	return {
		call: async (method, args) => {
			const value = await dispatchHostRpc(host, method, args, BACKGROUND_CONTEXT);
			if (value === undefined) {
				throw new Error(`unknown Petrus method: ${method}`);
			}
			return value;
		},
	};
}
