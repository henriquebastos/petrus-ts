import type { Context, ParamsOf, Reference, Self, Static, Watchable } from "@earendil-works/pi-roam/v1";
import {
	bool,
	contribute,
	callerKeyOf,
	defineFacet,
	forbidden,
	method,
	nul,
	obj,
	oneOf,
	PersonId,
	SessionId,
	str,
	ThingId,
	union,
	withAbortSignal,
	Workspace,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { Gives, ServerRuntime, SessionAccess, thingServer, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { petrus } from "./plugin.ts";
import { Link, Preview, RunOwner, SharedRun } from "./sharing.ts";

import type { Access } from "./src/sharing-policy.ts";
import { atOrigin, authorized, matches, onWorker, publisher, rights } from "./src/sharing-policy.ts";
const stored = obj({ project: WorkspaceId, link: Link });
const links = petrus.thingValue(SharedRun, "owner-links", { version: 1, schema: union([stored, nul()]), empty: null });
const route = { project: WorkspaceId, thing: ThingId, person: PersonId, owner: SessionId, origin: SessionId };
const receipt = oneOf("applied", "repeated", "unavailable");
const pinnedLink = obj({ link: Link, incarnation: str() });
const broker = petrus.local("broker", {
	version: 1,
	params: route,
	members: {
		publish: method(pinnedLink, bool()),
		inspect: method(pinnedLink, Preview),
		signal: method(obj({ incarnation: str(), run: str(), sourceRun: str(), transition: str() }), receipt),
	},
});

type Endpoint = ParamsOf<typeof broker>;
type LinkData = Static<typeof Link>;
type Factory = Parameters<Parameters<typeof defineFacet>[0]>[0];
type RightsSource = Pick<Self, "get" | "derive">;
type Worker = ParamsOf<typeof RunOwner>;
type Progress = Pick<NonNullable<Static<typeof Preview>>, "used" | "limit" | "status">;

function current(runtime: ServerRuntime, session: SessionId): ParamsOf<typeof RunOwner> {
	const incarnation = runtime.currentWorker(session);
	if (incarnation === undefined) throw forbidden("Run unavailable");
	return { session, incarnation };
}

// A dropped held route can cause Pi to restart a worker. Bound the hold and refuse a replacement.
function connected<T>(
	runtime: ServerRuntime,
	worker: Worker,
	ctx: Context,
	call: (owner: Reference<typeof RunOwner>, root: Context) => Promise<T>,
): Promise<T> {
	const bounded = withAbortSignal(AbortSignal.timeout(3000), ctx);
	return runtime.host.root(
		(root) =>
			onWorker(
				worker.incarnation,
				() => runtime.currentWorker(worker.session),
				() => root.get(RunOwner, worker),
				(remote) => call(remote, root),
			),
		bounded,
	);
}

function liveRights(self: RightsSource, params: Endpoint): Watchable<Access> {
	const { person, project, thing, owner, origin } = params;
	const callerKey = callerKeyOf({ kind: "person", person });
	const kind = self.get(WorkspaceKindOf, { workspace: project }).kind;
	const atProject = self.get(Gives, { workspace: project, callerKey }).answers;
	function sessionRights(session: SessionId): Watchable<Parameters<typeof rights>[1]> {
		const workspace = self.get(Workspace, { workspace: session }).info;
		const access = self.get(SessionAccess, { session, callerKey }).answer;
		return self.derive([workspace, access], ([here, answer]) => ({
			parent: here.parent,
			ticks: answer ? answer.ticks : null,
		}));
	}
	const sessions = [sessionRights(owner), sessionRights(origin)] as const;
	return self.derive([kind, atProject, ...sessions], ([name, places, target, source]) => {
		return rights(
			{
				project,
				isProject: name === Project.name,
				visible: Object.hasOwn(places, project),
				depth: places[thing]?.depth,
			},
			source,
			target,
		);
	});
}

function serveBroker(host: Factory): void {
	host.serve(broker, (params, self) => {
		const runtime = self.registry(ServerRuntime);
		const access = liveRights(self, params);
		const { owner, origin } = params;
		const progress = (worker: Worker, run: string, ctx: Context): Promise<Progress> =>
			connected(runtime.value, worker, ctx, (remote, root) => remote.inspect({ run }, root));
		return {
			publish: async ({ link: { run, arrival }, incarnation }, ctx) => {
				const target = { session: owner, incarnation };
				return (
					(await authorized(access, "publish", ctx, async (child) => {
						if (!arrival) {
							await progress(target, run, child);
							return true;
						}
						await progress(current(runtime.value, origin), arrival.sourceRun, child);
						return connected(runtime.value, target, child, (remote, root) =>
							remote.accepts({ run, transition: arrival.transition }, root),
						);
					})) === true
				);
			},
			inspect: ({ link: { run, arrival }, incarnation }, ctx) =>
				authorized(access, "read", ctx, async (child) => ({
					owner,
					run,
					...(await progress({ session: owner, incarnation }, run, child)),
					arrival: access.value.send ? arrival : null,
				})),
			signal: async ({ run, sourceRun, transition, incarnation }, ctx) =>
				(await authorized(access, "send", ctx, async (child) => {
					await progress(current(runtime.value, origin), sourceRun, child);
					const request = `shared:${origin}:${sourceRun}:${transition}`;
					return connected(runtime.value, { session: owner, incarnation }, child, (remote, root) =>
						remote.deliver({ run, request, transition }, root),
					);
				})) ?? "unavailable",
		};
	});
}

// Archived sessions refuse even the broker hold. A lost reply does not tell us whether a write landed.
async function available<T, F>(fallback: F, call: () => Promise<T>): Promise<T | F> {
	try {
		return await call();
	} catch {
		return fallback;
	}
}

const facet = defineFacet((host) => {
	// The creation hook has no registry of its own. Pin the worker before waiting for the broker.
	let pin: (session: SessionId) => Worker = () => {
		throw forbidden("Run unavailable");
	};
	contribute(host, petrus.id("owner-worker"), (self) => {
		const runtime = self.registry(ServerRuntime);
		pin = (session) => current(runtime.value, session);
	});
	serveBroker(host);
	thingServer(host, SharedRun, {
		values: [links],
		making: async ({ by, thing, workspace: project, input }, ctx) => {
			const { owner, origin } = input;

			const accepted = await available(false, async () => {
				if (!publisher(by, origin, owner)) return false;
				const { incarnation } = pin(owner);
				const service = await ctx.get(broker, { project, thing, person: by.person, owner, origin });
				return service.publish({ link: input, incarnation }, ctx);
			});
			if (!accepted) throw forbidden("Cannot share this run");
			await links.start(thing, { project, link: input }, ctx);
		},
		implement: ({ caller, self, thing, workspace }) => {
			const saved = links.at(self, thing).value;
			const person = caller.kind === "person" ? caller.person : undefined;
			function target(): { readonly link: LinkData; readonly params: Endpoint } | undefined {
				const matched = atOrigin(saved.value, workspace, person);
				if (!matched) return undefined;
				const { ref } = matched;
				const { owner, origin } = ref.link;
				return { link: ref.link, params: { person: matched.person, project: ref.project, thing, owner, origin } };
			}
			return {
				inspect: async (_, ctx) => {
					const route = target();
					if (!route) return null;
					return available(null, async () => {
						const { incarnation } = pin(route.params.owner);
						return (await ctx.get(broker, route.params)).inspect({ link: route.link, incarnation }, ctx);
					});
				},
				signal: async (asked, ctx) => {
					const route = target();
					if (!route) return "unavailable";
					return available("unavailable" as const, async () => {
						if (!matches(route.link.arrival, asked)) return "unavailable" as const;
						const { incarnation } = pin(route.params.owner);
						return (await ctx.get(broker, route.params)).signal(
							{ run: route.link.run, ...asked, incarnation },
							ctx,
						);
					});
				},
			};
		},
	});
});
export { facet as default };
