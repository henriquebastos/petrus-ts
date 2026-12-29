import type { Static } from "@earendil-works/pi-schema";
import { bool, arr, compile, int, obj, oneOf, opt, str, unknown } from "@earendil-works/pi-schema";
import type { Recording } from "@petrus/net-view-model";
import { readRecording } from "@petrus/net-view-model";

const id = str({ minLength: 1 });
const runs = arr(obj({ run: id, title: str(), incompatibleVersion: opt(int({ minimum: 1 })) }));
const script = obj({
	code: id,
	input: id,
	allowedTools: arr(id),
	timeoutMs: int({ minimum: 1 }),
	state: oneOf(["waiting", "granted", "claimed"]),
});
const pending = obj({
	id,
	node: id,
	kind: id,
	abortable: opt(bool()),
	prompt: opt(str()),
	options: opt(arr(obj({ variant: id, label: str() }))),
	conversationId: opt(id),
	script: opt(script),
});
const snapshot = obj({
	recording: unknown(),
	used: int({ minimum: 0 }),
	limit: int({ minimum: 0 }),
	status: str(),
	pending: arr(pending),
	artifacts: arr(obj({ operation: id, reference: opt(str()), summary: opt(str()) })),
});
const runList = compile(runs);
const inspection = compile(snapshot);

export type Snapshot = Readonly<Omit<Static<typeof snapshot>, "recording"> & { recording: Recording }>;

/** Only a listed run can become the selected run. */
export function readRuns(text: string): readonly Readonly<Static<typeof runs>[number]>[] {
	const data: unknown = JSON.parse(text);
	if (!runList.check(data)) throw new TypeError("Invalid run list.");
	return data;
}

/** Require the target and the firing's input before the pane can offer a grant. */
export function readSnapshot(text: string): Snapshot {
	const data: unknown = JSON.parse(text);
	if (!inspection.check(data)) throw new TypeError("Invalid run details.");
	if (data.pending.some((item) => item.script !== undefined && !item.conversationId))
		throw new TypeError("Missing script target.");
	return { ...data, recording: readRecording(data.recording) };
}
