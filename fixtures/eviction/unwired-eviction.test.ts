// Planted defect: opens Pi Durable Harness without wiring PI_DURABLE_DOCUMENT_RETENTION_MS into settings.documentRetentionMs.
// Under PI_DURABLE_DOCUMENT_RETENTION_MS=0, Pi Durable ignores the env var and keeps the document cached, so this test fails.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { DocumentAddress, DocumentPoint, DocumentRecord, Storage } from "@earendil-works/pi-durable";
import { createRegistry, defineDoc, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";

const probeDoc = defineDoc<{ n: number }>({
	kind: "fixture.eviction.probe",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ n: 0 }),
	checkpointWhen: () => false,
});

test("unwired Harness ignores PI_DURABLE_DOCUMENT_RETENTION_MS=0 and fails reload check", async () => {
	const backing = new MemoryStorage();
	let findCount = 0;
	const countingStorage: Storage = new Proxy(backing, {
		get: (target, property): unknown => {
			if (property === "findDocument") {
				return (
					address: DocumentAddress,
					at: DocumentPoint,
					ctx: typeof BACKGROUND_CONTEXT,
				): Promise<DocumentRecord | undefined> => {
					if (address.kind === probeDoc.definition.kind) {
						findCount += 1;
					}
					return target.findDocument(address, at, ctx);
				};
			}
			const value: unknown = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const harness = await Harness.open(
		countingStorage,
		{ models: createModels(), registry: createRegistry(), now: () => 0 },
		BACKGROUND_CONTEXT,
	);
	try {
		const root = await harness.root(BACKGROUND_CONTEXT);
		await harness.commit(async (tx) => {
			const draft = await tx.doc(probeDoc, root.id);
			draft.n = 1;
		}, BACKGROUND_CONTEXT);
		await new Promise((resolve) => {
			setImmediate(resolve);
		});
		const before = findCount;
		expect(await harness.snapshot(probeDoc, root.id, BACKGROUND_CONTEXT)).toStrictEqual({ n: 1 });
		expect(findCount - before).toBeGreaterThan(0);
	} finally {
		await harness.close(BACKGROUND_CONTEXT);
	}
});
