import type { LiveMessage, LiveView, Recording, ViewFrame } from "@petrus/net-view-model";
import { applyLive, readLiveMessage } from "@petrus/net-view-model";

const empty: ViewFrame = {
	kind: "initial",
	label: "Initial marking",
	at: null,
	binding: {},
	marking: {},
	enabled: [],
	inFlight: [],
};

/** A frame after an ingress that put this many saves on the place `saves`. */
function savesFrame(saves: number): ViewFrame {
	const marking = { saves: Array.from({ length: saves }, () => "save") };
	return {
		kind: "external",
		label: `save:${String(saves)}`,
		at: saves,
		binding: {},
		marking,
		enabled: [],
		inFlight: [],
	};
}

/** A recording of a net with one place and one transition, after this many saves. */
export function recordingOf(saves: number, title = "chat.md"): Recording {
	const frames = Array.from({ length: saves }, (_, index) => savesFrame(index + 1));
	return {
		format: "petrus-recording-2",
		title,
		source: "test",
		nodes: [
			{ id: "place:saves", kind: "place", name: "saves", detail: "Save" },
			{ id: "transition:read", kind: "transition", name: "read", detail: "save" },
		],
		arcs: [{ id: "read:input:0", source: "place:saves", target: "transition:read", label: "save" }],
		frames: [empty, ...frames],
		committedMarking: frames.at(-1)?.marking ?? {},
		committedInFlight: [],
	};
}

export function snapshotOf(saves: number, instance = "state@1"): LiveMessage {
	return { type: "recording", instance, recording: recordingOf(saves) };
}

/** The frames of the saves after `held`, up to `saves`, as the follower sends them. */
export function framesOf(held: number, saves: number): LiveMessage {
	const frames = Array.from({ length: saves - held }, (_, index) => savesFrame(held + index + 1));
	return {
		type: "frames",
		from: held + 1,
		frames,
		committedMarking: frames.at(-1)?.marking ?? {},
		committedInFlight: [],
	};
}

/** The messages of a feed, read from the texts of Server-Sent Events as they come. */
export type Events = {
	readonly messages: () => readonly LiveMessage[];
	/** What a display holds after the messages so far. */
	readonly view: () => LiveView | "resync" | null;
	/** Settles when the server ends the stream, or after `close`. */
	readonly ended: Promise<void>;
	readonly close: () => void;
};

/** What a display holds after these messages, which it applies one after another, over all its connections. */
export function viewOf(messages: readonly LiveMessage[]): LiveView | "resync" | null {
	return messages.reduce<LiveView | "resync" | null>(
		(view, message) => (view === "resync" ? view : applyLive(view, message)),
		null,
	);
}

/** Connects to the feed at the URL, as a browser's EventSource does, and collects its messages. */
export async function openEvents(url: string): Promise<Events> {
	const abort = new AbortController();
	const response = await fetch(url, { signal: abort.signal });
	const messages: LiveMessage[] = [];
	const read = async (): Promise<void> => {
		let text = "";
		for await (const chunk of response.body?.pipeThrough(new TextDecoderStream()) ?? []) {
			const events = (text + chunk).split("\n\n");
			text = events.pop() ?? "";
			messages.push(...events.map((event) => readLiveMessage(JSON.parse(event.replace(/^data: /, "")))));
		}
	};
	return {
		messages: () => messages,
		view: () => viewOf(messages),
		// An abort ends the reading with an error, which is the end that `close` asked for.
		ended: read().catch(() => undefined),
		close: () => {
			abort.abort();
		},
	};
}
