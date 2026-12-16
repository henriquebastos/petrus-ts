import { lstat, unlink } from "node:fs/promises";
import type { Socket } from "node:net";
import { connect } from "node:net";
import type { Link } from "@earendil-works/chord";

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Wraps a Node.js `net.Socket` (such as a Unix domain socket) as a Chord v2 `Link`
 * using 4-byte big-endian length-prefixed binary frames.
 *
 * Note: `@earendil-works/chord@1.10.0`'s built-in `ipcLink` targets Node `ChildProcess` IPC channels (`IpcPort`),
 * so local Unix domain socket IPC implements Chord's `Link` interface directly over `node:net`.
 */
export function createSocketLink(socket: Socket): Link {
	const state = createSocketLinkState(socket);
	attachSocketHandlers(socket, state);
	return buildLinkHandle(socket, state);
}

/** Connects to a local Unix domain socket and returns a Chord v2 `Link` backed by that connection. */
export function connectSocketLink(socketPath: string): Promise<Link> {
	return new Promise((resolveLink, rejectLink) => {
		const socket = connect(socketPath);
		const onError = (error: Error): void => {
			rejectLink(error);
		};
		socket.once("error", onError);
		socket.once("connect", () => {
			socket.removeListener("error", onError);
			resolveLink(createSocketLink(socket));
		});
	});
}

/**
 * Probes an existing Unix domain socket path before binding a daemon listener.
 * Rejects regular files/non-sockets without unlinking them, fails cleanly if a live daemon accepts connections,
 * and unlinks only stale Unix domain sockets (`ECONNREFUSED`).
 */
export async function probeAndPrepareUnixSocket(socketPath: string): Promise<void> {
	const existing = await statExistingPath(socketPath);
	if (existing === undefined) {
		return;
	}
	if (!existing.isSocket()) {
		throw new Error(`IPC socket path exists and is not a Unix domain socket: ${socketPath}`);
	}
	const probe = await probeUnixSocket(socketPath);
	if (probe === "live") {
		throw new Error(`IPC socket already in use by a live daemon: ${socketPath}`);
	}
	if (probe === "stale") {
		await unlink(socketPath).catch(() => undefined);
	}
}

async function statExistingPath(socketPath: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
	try {
		return await lstat(socketPath);
	} catch (error) {
		if (isEnoentError(error)) {
			return undefined;
		}
		throw error;
	}
}

function isEnoentError(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

type SocketProbeResult = "absent" | "stale" | "live";

function probeUnixSocket(socketPath: string): Promise<SocketProbeResult> {
	return new Promise((resolveProbe, rejectProbe) => {
		const socket = connect(socketPath);
		socket.once("connect", () => {
			socket.destroy();
			resolveProbe("live");
		});
		socket.once("error", (error: NodeJS.ErrnoException) => {
			handleProbeError(error, resolveProbe, rejectProbe);
		});
	});
}

function handleProbeError(
	error: NodeJS.ErrnoException,
	resolveProbe: (result: SocketProbeResult) => void,
	rejectProbe: (err: Error) => void,
): void {
	const code = error.code ?? "";
	if (code === "ENOENT") {
		resolveProbe("absent");
		return;
	}
	if (code === "ECONNREFUSED") {
		resolveProbe("stale");
		return;
	}
	rejectProbe(error);
}

type SocketLinkState = {
	pending: Buffer;
	queued: Uint8Array[];
	messageListener: ((message: Uint8Array) => void) | undefined;
	closeListener: (() => void) | undefined;
	closed: boolean;
};

function createSocketLinkState(_socket: Socket): SocketLinkState {
	return {
		pending: Buffer.alloc(0),
		queued: [],
		messageListener: undefined,
		closeListener: undefined,
		closed: false,
	};
}

function closeLinkState(socket: Socket, state: SocketLinkState): void {
	if (state.closed) {
		return;
	}
	state.closed = true;
	state.queued = [];
	state.pending = Buffer.alloc(0);
	const listener = state.closeListener;
	state.closeListener = undefined;
	state.messageListener = undefined;
	socket.destroy();
	listener?.();
}

function attachSocketHandlers(socket: Socket, state: SocketLinkState): void {
	socket.on("data", (chunk: Buffer) => {
		onSocketChunk(socket, state, chunk);
	});
	const onDone = (): void => {
		closeLinkState(socket, state);
	};
	socket.once("close", onDone);
	socket.once("end", onDone);
	socket.on("error", onDone);
}

function onSocketChunk(socket: Socket, state: SocketLinkState, chunk: Buffer): void {
	if (state.closed) {
		return;
	}
	state.pending = state.pending.length === 0 ? chunk : Buffer.concat([state.pending, chunk]);
	drainFrames(socket, state);
}

function drainFrames(socket: Socket, state: SocketLinkState): void {
	while (state.pending.length >= 4 && !state.closed) {
		const frameLen = state.pending.readUInt32BE(0);
		if (frameLen > MAX_FRAME_BYTES) {
			closeLinkState(socket, state);
			return;
		}
		if (state.pending.length < 4 + frameLen) {
			return;
		}
		const payload = Uint8Array.from(state.pending.subarray(4, 4 + frameLen));
		state.pending = state.pending.subarray(4 + frameLen);
		deliverFrame(state, payload);
	}
}

function deliverFrame(state: SocketLinkState, payload: Uint8Array): void {
	if (state.messageListener !== undefined) {
		state.messageListener(payload);
		return;
	}
	state.queued.push(payload);
}

function buildLinkHandle(socket: Socket, state: SocketLinkState): Link {
	return {
		send: (message) => {
			if (state.closed) {
				return;
			}
			const header = Buffer.allocUnsafe(4);
			header.writeUInt32BE(message.byteLength, 0);
			socket.write(header);
			socket.write(message);
		},
		onMessage: (listener) => {
			if (state.closed) {
				return;
			}
			state.messageListener = listener;
			const backlog = state.queued;
			state.queued = [];
			for (const item of backlog) {
				listener(item);
			}
		},
		close: () => {
			closeLinkState(socket, state);
		},
		onClose: (listener) => {
			if (state.closed) {
				listener();
				return;
			}
			state.closeListener = listener;
		},
	};
}
