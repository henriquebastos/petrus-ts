/**
 * Opens a Server-Sent Events feed of the sidecar at a path relative to the page: `message` gets the text of each
 * `data:` line, and `error` is called when the connection is lost or refused. The function it returns closes it.
 */
export type OpenEvents = (
	path: string,
	listener: { readonly message: (data: string) => void; readonly error: () => void },
) => () => void;

/** Asks Antigravity to open a file in its auxiliary pane. */
export type AuxPaneRequest = { readonly tabType: "fileView"; readonly uri: string };

/**
 * What Antigravity's sidecar preload offers the page (`window.sidecar.ui`). Standalone in a browser it offers
 * nothing, and the panel hides the buttons that need it. The panel calls each function as a method of the bridge.
 */
export type Bridge = {
	readonly toggleConversation?: ((conversationId: string) => void) | undefined;
	readonly toggleAuxPane?: ((request: AuxPaneRequest) => void) | undefined;
};
