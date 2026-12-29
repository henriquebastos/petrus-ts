import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { BACKGROUND_CONTEXT as ctx, sessionOf } from "@earendil-works/pi-roam/v1";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import type { PagePerson, TestServer } from "@earendil-works/pi-roam/v1/testing";
import { callAnswer, testModelProvider, thingsStore } from "@earendil-works/pi-roam/v1/testing";

type Repository = { readonly folder: string; readonly head: string; readonly base: string };
type Session = { readonly session: SessionId; readonly path: string };

function repository(home: string): Repository {
	const folder = join(home, "review");
	mkdirSync(folder);
	const git = (...args: string[]): string => execFileSync("git", args, { cwd: folder, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "main");
	function commit(name: string): string {
		git(
			"-c",
			"user.name=Reviewer",
			"-c",
			"user.email=review@example.invalid",
			"commit",
			"--allow-empty",
			"-qm",
			name,
		);
		return git("rev-parse", "HEAD");
	}
	return { folder, base: commit("base"), head: commit("head") };
}

const inspect = `const git = await tools.bash({command: "git rev-parse HEAD && echo inspected >> count"});
if (git.exitCode !== 0) throw Error(git.output);
const head = git.output.trim();
if (!input.binding.base || input.binding.base === head) throw Error("Expected a new revision.");
return {variant: "inspected", value: head};`;

function author({ base, head }: Repository): string {
	const source = `net inspection
colour Revision = "${base}" | "${head}"
place (ready): Revision
place (review): Revision
place (done): Revision
(ready) -base-> [inspect]
handler [inspect]
  variant inspected(revision: Revision): -revision-> (review)
(review) -revision-> [approve]
handler [approve]
  variant release: -revision-> (done)
marking initial (ready) <- "${base}"
final (done)
invariant "one job" (ready) + [inspect] + (review) + [approve] + (done) = 1`;
	const play = `net "workflow.pnet"
reserve [inspect] base = "${base}"
complete [inspect] inspected <- "${head}"
reserve [approve] revision = "${head}"
expect (done) empty
complete [approve] release
expect (done) == "${head}"
expect quiescent`;
	const bindings = {
		inspect: { driver: "script", config: { code: inspect, allowedTools: ["bash"], timeoutMs: 30000 } },
		approve: {
			driver: "human",
			config: { prompt: "Release this revision?", options: [{ variant: "release", label: "Release" }] },
		},
	};
	return `const bundle = ${JSON.stringify({ source, plays: [play], bindings, startLimit: 3 })};
bundle.bindings.inspect.config.target = (await tools.petrus__capabilities({})).conversation;
const saved = await tools.petrus__define({bundle});
if (!saved.definition) throw Error(JSON.stringify(saved));
return await tools.petrus__start({definition: saved.definition, request: "review"});`;
}

const execute = `const [{run}] = await tools.petrus__list({});
const {pending} = await tools.petrus__inspect({run});
return await tools.petrus__execute({run, operation: pending[0].operationId});`;

async function scriptedSession(
	server: TestServer,
	by: PagePerson,
	folder: string,
	name: string,
	script: readonly string[],
): Promise<Session> {
	const machine = await server.host.root(
		async (root) => (await root.get(OneThing, { kind: ThisDevice.name })).thing.value,
		ctx,
	);
	const store = await thingsStore(server.host, ctx);
	const provider = await testModelProvider(server, { workspace: store.pi, by, script }, ctx);
	const input = {
		location: { kind: "folder", location: { machine, folder } },
		model: { provider, model: "faux-1", thinking: "off" },
	};
	const session = sessionOf(
		await store.makeWorkspace(
			{
				workspace: store.pi,
				kind: SessionWorkspace.name,
				name,
				by: { kind: by.kind, person: by.person },
				input,
			},
			ctx,
		),
	);
	return { session, path: `/w/${store.pi}/${session}?app=pi.coding.app` };
}

/** The session, repository and scripted model belong to the test server. */
export async function review(server: TestServer, by: PagePerson): Promise<Repository & Session> {
	const repo = repository(server.home);
	const session = await scriptedSession(server, by, repo.folder, "Review HEAD", [
		callAnswer("codemode", { code: author(repo) }),
		"Open Petrus to grant access.",
		callAnswer("codemode", { code: execute }),
		"Check the decision in Petrus.",
	]);
	return { ...repo, ...session };
}

/** Run the guide once in an empty folder. Later messages cannot start another draft. */
export function draft(server: TestServer, by: PagePerson, code: string): Promise<Session> {
	const folder = join(server.home, "draft");
	mkdirSync(folder);
	return scriptedSession(server, by, folder, "Petrus draft demo", [
		callAnswer("codemode", { code }),
		"Open Petrus to decide.",
	]);
}
