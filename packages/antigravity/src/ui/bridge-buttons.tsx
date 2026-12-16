import type { ReactElement } from "react";
import type { Bridge } from "./seams.ts";

/** Opens the agent's conversation in Antigravity. Absent with no conversation, or standalone with no bridge. */
export function OpenChatButton({
	bridge,
	conversationId,
}: {
	readonly bridge: Bridge;
	readonly conversationId: string | undefined;
}): ReactElement | null {
	if (conversationId === undefined || bridge.toggleConversation === undefined) return null;
	return (
		<button
			type="button"
			className="action-button"
			onClick={() => {
				bridge.toggleConversation?.(conversationId);
			}}
		>
			Open Chat
		</button>
	);
}

/** Opens the instance's `.pnet` file in Antigravity's file view. Absent with no file, or with no bridge. */
export function OpenNetFileButton({
	bridge,
	netFile,
}: {
	readonly bridge: Bridge;
	readonly netFile: string | undefined;
}): ReactElement | null {
	if (netFile === undefined || bridge.toggleAuxPane === undefined) return null;
	return (
		<button
			type="button"
			className="action-button"
			onClick={() => {
				bridge.toggleAuxPane?.({ tabType: "fileView", uri: `file://${netFile}` });
			}}
		>
			Open .pnet
		</button>
	);
}
