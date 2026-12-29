import flow from "@xyflow/react/dist/style.css";
import viewer from "@petrus/net-viewer-react/style.css";
import type { ReactElement, ReactNode } from "react";
import { useCallback, useState } from "react";
import { createPortal } from "react-dom";

const styles = `
:host { display: block; height: 100%; min-width: 0; min-height: 0; overflow: auto; }
.petrus {
	container-type: inline-size;
	display: flex;
	flex-direction: column;
	height: 100%;
	font-size: 13px;
	overflow-wrap: anywhere;
}
.summary { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 6px 10px; background: var(--mantle); }
.summary select { max-width: 100%; font: inherit; color: inherit; background: var(--base); border: 1px solid var(--line); border-radius: 4px; padding: 3px; }
.petrus > p, .reports { margin: 0; padding: 6px 10px; }
.reports { max-height: 30%; overflow: auto; flex: none; }
.reports summary { cursor: pointer; color: var(--selection); }
.reports article, .scripts article { padding: 6px 0; border-top: 1px solid var(--line); }
.reports pre, .scripts pre { margin: 4px 0; user-select: text; }
.scripts { width: 100%; min-width: 0; }
.scripts pre { background: var(--base); padding: 8px; border-radius: 6px; }
.scripts p { margin: 4px 0; }
.scripts code.binding { display: block; user-select: text; }
[role=alert] { color: var(--error); }
.petrus .viewer { flex: 1 0 480px; height: auto; min-height: 0; }
.petrus .workspace { display: grid; grid-template-columns: minmax(0, 1fr) 320px; }
.petrus .canvas { height: auto; min-height: 0; }
/* React Flow measures the wrapper, not the absolute name below the shape (4px gap and a 13px × 1.25 line). */
.petrus .react-flow__node-petri { padding-bottom: 21px; }
.petrus .react-flow__controls { flex-direction: row; }
.petrus .rail { min-width: 0; max-height: none; }
.petrus .step-inspector { max-height: 32%; }
.petrus .rail-actions { max-height: 35%; overflow: auto; }
.petrus .tabs { flex-wrap: wrap; }
.petrus .statusbar-note, .petrus .topbar-end { display: none; }
@container (width < 720px) {
	.petrus .viewer { flex-basis: 700px; }
	.petrus .workspace { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 2fr); }
	.petrus .tape { height: 44px; }
	.petrus .rail { border: none; border-top: 1px solid var(--line); }
	.petrus .transport { flex-wrap: wrap; height: auto; }
}
`;

function attach(host: HTMLDivElement): ShadowRoot {
	if (host.shadowRoot) return host.shadowRoot;
	const root = host.attachShadow({ mode: "open" });
	// Pi's page policy blocks inline style elements. The viewer normally styles a whole document.
	const sheet = new CSSStyleSheet();
	sheet.replaceSync([flow, viewer.replaceAll(":root", ".petrus").replace("body {", ".petrus {"), styles].join("\n"));
	root.adoptedStyleSheets = [sheet];
	return root;
}

/** Keep React Flow and viewer selectors out of the surrounding session. */
export function Shadow({ children }: { readonly children: ReactNode }): ReactElement {
	const [root, setRoot] = useState<ShadowRoot>();
	const mount = useCallback((host: HTMLDivElement | null) => {
		if (host) setRoot(attach(host));
	}, []);
	return (
		<div data-petrus-pane="" ref={mount}>
			{root && createPortal(<div className="petrus">{children}</div>, root)}
		</div>
	);
}
