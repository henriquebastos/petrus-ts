import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { testServer, testHarness, TEST_MODEL_PROVIDER } from "@earendil-works/pi-roam/v1/testing";
import { call } from "./session.mts";
const plugin = process.env.PETRUS_PLUGIN;
assert.ok(plugin);
const bundle = {
	source: `net review
(ready) -> [publish] -> (done)
marking initial (ready) <- ()
final (done)`,
	plays: ["fire [publish]\nexpect (done) count 1"],
};
void test("two runs pin the same graph and survive a worker restart without repeating starts", async () => {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			const result = await call(
				h,
				`const d=await tools.petrus__define({bundle:${JSON.stringify(bundle)}});if(!d.definition)throw Error(JSON.stringify(d));
 const start=request=>tools.petrus__start({definition:d.definition,request});const a=await start('publish');const b=await start('publish again');const retry=await start('publish');return [a.run,b.run,a.run===retry.run]`,
			);
			assert.match(result, /\["\d+","\d+",true\]/);
			await (await h.harness(ctx)).durable.waitForIdle(ctx);
			await h.restart(ctx);
			const rows = await call(
				h,
				`const all=await tools.petrus__list({});return await Promise.all(all.map(async ({run})=>{const s=await tools.petrus__inspect({run});return [s.marking,s.used]}))`,
			);
			assert.match(rows, /\[\[{"done":\[null\]},1\],\[{"done":\[null\]},1\]\]/);
			assert.deepEqual(h.errors, []);
		} finally {
			await h.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});

const arrivals = {
	source: `net review
[arrive] -> (ready) -> [publish] -> (done)`,
	scenario: `marking initial (ready) <- ()
final (done)`,
	plays: ["fire [arrive]\nfire [publish]\nexpect (done) count 1"],
};

void test("concurrent retries keep one run and one arrival across a restart and reject changed input", async () => {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			const definitions = await call(
				h,
				`const [first,second]=await Promise.all([${JSON.stringify(arrivals)},${JSON.stringify(bundle)}].map(bundle=>tools.petrus__define({bundle})));
 const launch=definition=>tools.petrus__start({definition,request:'one'});
 const pair=await Promise.all([launch(first.definition),launch(first.definition)]);
 let conflict=false;try{await launch(second.definition)}catch{conflict=true}
 const next=await tools.petrus__start({definition:second.definition,request:'two'});
 const run=pair[0].run;
 const send=()=>tools.petrus__deliver({run,request:'arrived',transition:'arrive',variant:'done',value:null});
 const statuses=(await Promise.all([send(),send()])).map(o=>o.status).sort();
 return [pair[1].run===run,conflict,next.run!==run,statuses]`,
			);
			assert.match(definitions, /\[true,true,true,\["applied","repeated"\]\]/);
			await (await h.harness(ctx)).durable.waitForIdle(ctx);
			await h.restart(ctx);
			const stable = await call(
				h,
				`const [{run}]=await tools.petrus__list({});
 const send=transition=>tools.petrus__deliver({run,request:'arrived',transition,variant:'done',value:null});
 let conflict=false;try{await send('changed')}catch{conflict=true}
 const status=await send('arrive'); const state=await tools.petrus__inspect({run});
 return [conflict,status.status,state.marking,state.used]`,
			);
			assert.match(stable, /\[true,"repeated",{"done":\[null\]},1\]/);
			assert.deepEqual(h.errors, []);
		} finally {
			await h.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});

void test("an agent cannot cancel a human choice even when its firing ID exceeds the request limit", async () => {
	const server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
	try {
		const h = await testHarness(server, { plugins: [plugin] }, ctx);
		try {
			const gate = "review".repeat(43);
			const human = {
				source: `(ready) -> [${gate}]
handler [${gate}]
  variant done: -> (done)
marking initial (ready) <- ()
final (done)`,
				bindings: { [gate]: { driver: "human", config: { prompt: "Ready?" } } },
			};
			const result = await call(
				h,
				`const d=await tools.petrus__define({bundle:${JSON.stringify(human)}});
 if(!d.definition)throw Error(JSON.stringify(d));
 return await tools.petrus__start({definition:d.definition,request:'long'})`,
			);
			assert.match(result, /"repeated":false/);
			const status = await call(
				h,
				`const [{run}]=await tools.petrus__list({});
 const result=await tools.petrus__abort({run,operation:'${gate}/1'});
 const state=await tools.petrus__inspect({run});return [result.status,state.pending.length,state.marking]`,
			);
			assert.match(status, /\["denied",1,\{\}\]/);
			assert.deepEqual(h.errors, []);
		} finally {
			await h.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
