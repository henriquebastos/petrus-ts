import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { arr, int, lit, map, num, obj, str, unknown } from "@earendil-works/pi-schema";
import { parseJson } from "../../scripts/json.ts";
import { readRecording } from "@petrus/net-view-model";
import type { Recording, ViewFrame, ViewNode } from "@petrus/net-view-model";

const url = process.argv[2];
if (url === undefined) throw new Error("Pass the running viewer URL");
const response = await fetch(new URL("run.json", url));
assert.equal(response.status, 200);
const recording = readRecording(await response.json());
assert.deepEqual(
	recording,
	readRecording(JSON.parse(await readFile(new URL("viewer/public/run.json", import.meta.url), "utf8"))),
);
assert.deepEqual(recording.committedMarking, { used: ["item 1", "item 2", "item 3"], free: ["slot", "slot"] });
assert.equal(recording.frames[0]?.kind, "initial");
assert.equal(recording.frames.flatMap((frame) => frame.started ?? []).length, 6);
assert.equal(recording.frames.flatMap((frame) => frame.completed ?? []).length, 6);
const initialCursor = "0 / " + String(recording.frames.length - 1);

const dining = readRecording(await (await fetch(new URL("dining.json", url))).json());
assert.deepEqual(
	dining,
	readRecording(JSON.parse(await readFile(new URL("viewer/public/dining.json", import.meta.url), "utf8"))),
);
assert.deepEqual(dining.committedMarking.fed?.slice().sort(), ["p0", "p1", "p2", "p3", "p4"]);
assert.deepEqual(dining.committedMarking.forks?.slice().sort(), ["f0", "f1", "f2", "f3", "f4"]);

const session = `proof-${String(process.pid)}`;
function browser(...args: string[]): string {
	return execFileSync("agent-browser", ["--session", session, ...args], { encoding: "utf8", timeout: 30_000 });
}

const observation = obj(
	{
		success: lit(true),
		data: obj(
			{
				result: obj(
					{
						nodes: map(str()),
						enabled: arr(str()),
						tokens: arr(unknown()),
						edges: int(),
						cursor: str(),
					},
					{ open: true },
				),
			},
			{ open: true },
		),
	},
	{ open: true },
);

const inspect = `({
 nodes: Object.fromEntries([...document.querySelectorAll('.react-flow__node')].map(n => [n.dataset.id, n.querySelector('.petri-node').dataset.tokens])),
 enabled: [...document.querySelectorAll('.transition[data-enabled="true"] .node-name, .handler[data-enabled="true"] .node-name')].map(n => n.textContent),
 tokens: [...document.querySelectorAll('.tokens pre')].map(n => JSON.parse(n.textContent)),
 edges: document.querySelectorAll('.react-flow__edge').length,
 cursor: document.querySelector('output').textContent
})`;

function assertPlaceCounts(
	nodes: readonly ViewNode[],
	frame: ViewFrame,
	displayed: Readonly<Record<string, string>>,
): void {
	for (const node of nodes.filter(({ kind }) => kind === "place")) {
		assert.equal(displayed[node.id], String(frame.marking[node.name]?.length ?? 0), node.name);
	}
}

/** The node inspector is one tab of the rail. A new viewer opens on the run history. */
function openNodeTab(): void {
	browser("click", '.tabs [role="tab"]:nth-of-type(3)');
}

const sizes = obj(
	{
		success: lit(true),
		data: obj({ result: obj({ place: num(), name: num() }, { open: true }) }, { open: true }),
	},
	{ open: true },
);

const measure = `({
 place: document.querySelector('.place .shape').getBoundingClientRect().width,
 name: parseFloat(getComputedStyle(document.querySelector('.node-name')).fontSize)
  * new DOMMatrix(getComputedStyle(document.querySelector('.react-flow__viewport')).transform).a
})`;

/** At the zoom that fits the net, a place and a name are large enough to read. */
function assertReadable(title: string): void {
	const { place, name } = parseJson(browser("eval", "--json", measure), sizes).data.result;
	assert.ok(place >= 36, `${title}: a place is ${String(place)} px wide on screen`);
	assert.ok(name >= 10, `${title}: a name is ${String(name)} px high on screen`);
}

function verifyFrames(run: Recording, defaultPlace: string): void {
	assertReadable(run.title);
	openNodeTab();
	for (const [index, frame] of run.frames.entries()) {
		browser("click", `[data-tick="${String(index)}"]`);
		const place = Object.keys(frame.marking).find((id) => (frame.marking[id]?.length ?? 0) > 0) ?? defaultPlace;
		browser("select", "#node-choice", `place:${place}`);
		const {
			data: { result },
		} = parseJson(browser("eval", "--json", inspect), observation);
		assert.equal(result.cursor, `${String(index)} / ${String(run.frames.length - 1)}`);
		assert.equal(Object.keys(result.nodes).length, run.nodes.length);
		assert.equal(result.edges, run.arcs.length);
		assertPlaceCounts(run.nodes, frame, result.nodes);
		assert.deepEqual(new Set(result.enabled), new Set(frame.enabled.map(({ transition }) => transition)));
		assert.deepEqual(result.tokens, frame.marking[place] ?? []);
	}
}

try {
	browser("open", url);
	browser("set", "viewport", "1440", "1050", "2");
	browser("set", "media", "light");
	browser("wait", "--text", "Producer & consumer");
	browser("wait", "--fn", "document.querySelectorAll('.react-flow__edge').length === 6");
	verifyFrames(recording, "free");
	browser("click", '[aria-label="First frame"]');
	browser("click", '[aria-label="Final frame"]');
	browser("select", "#node-choice", "place:used");
	const final = parseJson(browser("eval", "--json", inspect), observation).data.result;
	assert.deepEqual(final.tokens, ["item 1", "item 2", "item 3"]);
	browser("reload");
	browser("wait", "--text", "Producer & consumer");
	assert.equal(parseJson(browser("eval", "--json", inspect), observation).data.result.cursor, initialCursor);
	const colors = ["body", ".rail", ".card", ".react-flow__controls-button"].map(
		(selector) => `getComputedStyle(document.querySelector('${selector}')).backgroundColor`,
	);
	const light = colors.map((query) => browser("eval", query));
	const beforeTheme = parseJson(browser("eval", "--json", inspect), observation).data.result;
	browser("set", "media", "dark");
	browser("wait", ".react-flow.dark");
	for (const [index, query] of colors.entries()) assert.notEqual(browser("eval", query), light[index], query);
	assert.deepEqual(parseJson(browser("eval", "--json", inspect), observation).data.result, beforeTheme);
	browser("set", "media", "light");
	browser("wait", ".react-flow.light");
	assert.deepEqual(
		colors.map((query) => browser("eval", query)),
		light,
	);
	console.log(
		`PASS: ${String(recording.frames.length)} replay positions, 6 nodes, 6 arcs, all place counts, enabled transitions, inspected token values, final items, and reload.`,
	);
	console.log("PASS: system theme changes update colors without changing the replay or selected tokens.");
	console.log(recording.source);
	browser("select", '[aria-label="Example net"]', "dining.json");
	browser("wait", "--text", "Dining philosophers");
	browser("wait", "--fn", `document.querySelectorAll('.react-flow__edge').length === ${String(dining.arcs.length)}`);
	verifyFrames(dining, "fed");
	console.log(
		`PASS: the same viewer renders all ${String(dining.frames.length)} dining positions, ${String(dining.nodes.length)} nodes, and ${String(dining.arcs.length)} arcs. All philosophers finish and all forks return.`,
	);
	for (const scenario of ["skip-b", "arrival-first", "selection-first"] as const) {
		const file = `pr-${scenario}.json`;
		// The preview server closes idle connections, and fetch may pick one that it has just closed: ask once more.
		const request = (): Promise<Response> => fetch(new URL(file, url), { headers: { Connection: "close" } });
		const run = readRecording(await (await request().catch(request)).json());
		assert.deepEqual(
			run,
			readRecording(JSON.parse(await readFile(new URL(`viewer/public/${file}`, import.meta.url), "utf8"))),
		);
		const reports = parseJson(JSON.stringify(run.committedMarking.Reports), arr(obj({ seq: int() }, { open: true })));
		assert.deepEqual(
			reports.map(({ seq }) => seq),
			scenario === "selection-first" ? [1, 2, 3] : [1, 3],
		);
		browser("select", '[aria-label="Example net"]', file);
		browser("wait", "--text", run.title);
		browser("wait", "--fn", `document.querySelectorAll('.react-flow__edge').length === ${String(run.arcs.length)}`);
		verifyFrames(run, "Reports");
		console.log(
			`PASS: ${scenario}, ${String(run.frames.length)} positions, all token values and enabled bindings, reports ${reports.map(({ seq }) => seq).join(", ")}.`,
		);
	}
	browser("select", '[aria-label="Example net"]', "run.json");
	browser("wait", "--text", "Producer & consumer");
	assert.equal(parseJson(browser("eval", "--json", inspect), observation).data.result.cursor, initialCursor);
	console.log(
		"PASS: switching nets resets selection and replay. All served recordings match the local runtime output.",
	);
} finally {
	browser("close");
}
