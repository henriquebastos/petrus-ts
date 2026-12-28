import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { arr, bool, int, lit, map, obj, str } from "@earendil-works/pi-schema";
import { build } from "esbuild";
import type { Recording } from "../packages/net-view-model/src/index.ts";
import type { BrowserSession } from "./e2e-helpers.ts";
import { parseJson } from "./json.ts";

// Bundle the production viewer against the same browser dependencies as the classical recordings.
// No server, feed or earlier frame is available to this page.
async function standalonePage(dir: string, recording: Recording): Promise<string> {
	const page = join(dir, "warehouse.html");
	await build({
		stdin: {
			resolveDir: resolve(import.meta.dirname, "../examples/classics"),
			loader: "jsx",
			contents: `
				import { createRoot } from 'react-dom/client';
				import { readRecording } from '@petrus/net-view-model';
				import { layoutNet } from '@petrus/net-layout';
				import { Viewer } from '@petrus/net-viewer-react';
				import '@xyflow/react/dist/style.css';
				import '@petrus/net-viewer-react/style.css';
				const recording = readRecording(${JSON.stringify(recording)});
				const timer = (ms, tick) => {
					const id = setInterval(tick, ms);
					return () => clearInterval(id);
				};
				layoutNet(recording).then(layout => createRoot(document.getElementById('root')).render(
					<Viewer recording={recording} layout={layout} timer={timer} feed={undefined} clock={undefined} />
				));`,
		},
		jsx: "automatic",
		bundle: true,
		minify: true,
		outfile: join(dir, "warehouse.js"),
	});
	writeFileSync(
		page,
		`<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="warehouse.css"><div id="root"></div><script src="warehouse.js"></script>`,
	);
	return pathToFileURL(page).href;
}

const inspection = obj(
	{
		success: lit(true),
		data: obj(
			{
				result: obj({
					cards: arr(str()),
					facts: arr(str()),
					markers: arr(str()),
					counts: arr(str()),
					rows: arr(arr(str())),
					dots: map(int()),
					badges: int(),
					edges: arr(str()),
					auditSeparated: bool(),
				}),
			},
			{ open: true },
		),
	},
	{ open: true },
);

// A visible box may contain clipped text. Check the actual glyph bounds and hit-test both ends in the rail.
const inspect = `(() => {
	// Let Chromium resolve the alpha of the viewer's solid colors, regardless of CSS color syntax.
	const swatch = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
	const painted = color => {
		swatch.clearRect(0, 0, 1, 1);
		swatch.fillStyle = 'transparent';
		swatch.fillStyle = color;
		swatch.fillRect(0, 0, 1, 1);
		return swatch.getImageData(0, 0, 1, 1).data[3] > 0;
	};
	const shown = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
	const hit = (el, x, y) => el.contains(document.elementFromPoint(x, y));
	const visible = el => {
		const range = document.createRange();
		range.selectNodeContents(el);
		const text = range.getBoundingClientRect();
		const y = text.top + text.height / 2;
		if (!shown(el) || text.width <= 0 || text.height <= 0 || !painted(getComputedStyle(el).webkitTextFillColor)) return 'not visible';
		if (el.matches('pre') && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)) return 'clipped';
		const samples = [text.left + 1, text.left + text.width / 2, text.right - 1];
		if (!samples.every(x => hit(el, x, y))) return 'clipped';
		return el.textContent;
	};
	const all = (selector, root = document) => Array.from(root.querySelectorAll(selector));
	const dotVisible = dot => {
		const box = dot.getBoundingClientRect();
		return shown(dot) && box.width > 0 && box.height > 0 && painted(getComputedStyle(dot).backgroundColor)
			&& hit(dot, box.x + box.width / 2, box.y + box.height / 2);
	};
	// Horizontal and vertical SVG paths can have a zero-height or zero-width bounding box.
	const routes = [];
	for (const edge of all('.react-flow__edge[data-id*=":dispatch:"]')) {
		const path = edge.querySelector('.react-flow__edge-path');
		if (!path || !shown(path)) continue;
		const paint = getComputedStyle(path);
		const box = path.getBoundingClientRect();
		if (!painted(paint.stroke) || parseFloat(paint.strokeWidth) <= 0 || parseFloat(paint.strokeOpacity) <= 0) continue;
		const length = path.getTotalLength();
		if (box.width + box.height === 0 || length === 0) continue;
		const mid = path.getPointAtLength(length / 2).matrixTransform(path.getScreenCTM());
		if (document.elementsFromPoint(mid.x, mid.y).includes(path)) routes.push({id: edge.dataset.id, mid});
	}
	const first = routes.find(route => route.id === 'output:dispatch:ok:1')?.mid;
	const second = routes.find(route => route.id === 'output:dispatch:ok:2')?.mid;
	return {
		cards: all('.history .card-label').map(visible),
		facts: all('.step-facts dd, [aria-label="Frame binding"]').map(visible),
		markers: ['read', 'inhibitor'].map(kind => document.querySelector('[data-id="' + kind + ':dispatch:0"] .react-flow__edge-path').getAttribute('marker-end')),
		counts: all('.step-inspector [aria-label] > h3 .count').map(visible),
		rows: all('.step-inspector [data-arc-id]').map(row => [
			row.parentElement.ariaLabel, row.dataset.arcId,
			...Array.from(row.querySelectorAll('.focus-name, .change-delta, pre'), visible)
		]),
		dots: Object.fromEntries(all('.react-flow__node[data-id^="place:"]').map(node => [
			node.dataset.id.slice(6), all('.token-dot', node).filter(dotVisible).length
		])),
		badges: all('.busy-badge, .pending-badge').length,
		edges: routes.map(route => route.id).sort(),
		auditSeparated: !!first && !!second && Math.hypot(first.x - second.x, first.y - second.y) > 1
	};
})()`;

function assertVisibleFrame(browser: BrowserSession, probe = inspect): void {
	const { result } = parseJson(browser.run("eval", "--json", probe), inspection).data;
	assert.deepEqual(result.cards, ["dispatch → ok"]);
	assert.deepEqual(result.facts, ["complete", "dispatch", "dispatch/2", "ok", "t30", '{"order":"contract"}']);
	assert.equal(result.markers[0], "none");
	assert.match(result.markers[1] ?? "", /^url\(#petrus-circle(?:-selected)?\)$/);
	assert.deepEqual(result.counts, ["2", "2", "3", "3"]);
	const token = '"contract"';
	assert.deepEqual(
		result.rows,
		[
			["Consumed inputs", "input:dispatch:0", "paid", "1", token],
			["Consumed inputs", "input:dispatch:1", "packed", "1", token],
			["Tested conditions", "read:dispatch:0", "approved", "read", token],
			["Tested conditions", "inhibitor:dispatch:0", "hold", "inhibitor", token],
			["Produced outputs", "output:dispatch:ok:0", "shipment", "1", token],
			["Produced outputs", "output:dispatch:ok:1", "audit", "1", token],
			["Produced outputs", "output:dispatch:ok:2", "audit", "1", token],
		],
		"expected seven visible evidence rows",
	);
	assert.deepEqual(result.edges, result.rows.map((row) => row[1]).sort(), "expected seven visible dispatch paths");
	assert.ok(result.auditSeparated, "expected distinct audit routes");
	assert.deepEqual(
		result.dots,
		{ paid: 0, packed: 0, approved: 0, hold: 1, shipment: 1, audit: 2 },
		"expected visible token dots",
	);
	assert.equal(result.badges, 0);
}

// Mutate one inline style for one synchronous inspection. Restore even if the browser-side measurement throws.
function checkVisibilityControls(browser: BrowserSession): void {
	const token = '[data-arc-id="output:dispatch:ok:2"] pre';
	const edge = '[data-id="output:dispatch:ok:2"] .react-flow__edge-path';
	const dot = '[data-id="place:audit"] .token-dot:last-child';
	const rowError = /expected seven visible evidence rows/;
	const pathError = /expected seven visible dispatch paths/;
	const dotError = /expected visible token dots/;
	const controls = [
		[token, `target.style.color = 'transparent'`, rowError],
		[token, `target.style.opacity = '0'`, rowError],
		[
			token,
			`Object.assign(target.style, {whiteSpace:'pre', maxWidth:'0', overflow:'hidden', paddingInline:'0'})`,
			rowError,
		],
		[edge, `target.style.display = 'none'`, pathError],
		[edge, `target.style.stroke = 'transparent'`, pathError],
		[edge, `target.style.clipPath = 'inset(100%)'`, pathError],
		[dot, `target.style.display = 'none'`, dotError],
		[dot, `target.style.backgroundColor = 'transparent'`, dotError],
		[
			edge,
			`target.style.d = getComputedStyle(document.querySelector('[data-id="output:dispatch:ok:1"] .react-flow__edge-path')).d`,
			/expected distinct audit routes/,
		],
	] as const;
	for (const [selector, change, expected] of controls) {
		const probe = `(() => {
			const target = document.querySelector('${selector}');
			const previous = target.style.cssText;
			try {
				${change};
				return ${inspect};
			} finally {
				target.style.cssText = previous;
			}
		})()`;
		assert.throws(
			() => {
				assertVisibleFrame(browser, probe);
			},
			expected,
			`missed fault: ${change}`,
		);
	}
}

/** Prove that a standalone completion shows the original tests and both equal audit outputs, not just their count. */
export async function verifyColdViewer(
	browser: BrowserSession,
	dir: string,
	recording: Recording,
	screenshot: string,
): Promise<void> {
	browser.run("open", "about:blank");
	browser.run("set", "viewport", "1280", "1250");
	browser.run("open", await standalonePage(dir, recording));
	browser.run("wait", '.step-kind[data-kind="complete"]');
	browser.run("wait", "--fn", "document.querySelectorAll('.react-flow__edge').length > 0");
	assertVisibleFrame(browser);
	checkVisibilityControls(browser);
	assertVisibleFrame(browser);
	browser.run("screenshot", screenshot);
}
