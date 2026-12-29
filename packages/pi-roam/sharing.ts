import {
	bool,
	editor,
	int,
	method,
	nul,
	obj,
	oneOf,
	participant,
	Session,
	SessionId,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { petrus } from "./plugin.ts";

const messages = petrus.messages({ en: { read: "Inspect progress", send: "Report an arrival" } }, "sharing");
/** Labels for the project permissions. */
export const shareTranslations = messages.translations;
const run = str({ min: 1, max: 16 });
const transition = str({ min: 1, max: 128 });
const arrival = obj({ sourceRun: run, transition });
const optionalArrival = union([arrival, nul()]);
const budget = { status: str(), used: int(), limit: int() };
const sent = oneOf("applied", "repeated", "unavailable");

/** Only the server can reach this worker contract. It cannot resolve pending operations. */
export const RunOwner = petrus.remote("run-owner", {
	version: 1,
	params: { session: SessionId, incarnation: str() },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		inspect: method(obj({ run }), obj(budget)),
		accepts: method(obj({ run, transition }), bool()),
		deliver: method(obj({ run, request: str({ max: 256 }), transition }), sent),
	},
});

/** A reference never contains the marking, artifacts or executable code. */
export const Link = obj({ owner: SessionId, origin: SessionId, run, arrival: optionalArrival });
/** The broker returns no data on loss of access or worker failure. */
export const Preview = union([obj({ ...budget, owner: SessionId, run, arrival: optionalArrival }), nul()]);
/** A person may share progress alone, or also allow one unit arrival from one other run. */
export const SharedRun = petrus.thing("shared-run", {
	version: 1,
	make: { atLeast: editor, for: "people" },
	input: Link,
	methods: { inspect: method(obj({}), Preview), signal: method(arrival, sent) },
	ticks: {
		read: { atLeast: viewer, for: "people", label: messages.message("read"), gives: ["inspect"] },
		send: { atLeast: participant, for: "people", label: messages.message("send"), gives: ["read", "signal"] },
	},
});
