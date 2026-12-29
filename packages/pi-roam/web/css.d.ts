// Pi declares *.css for side effects. The packer loads these two stylesheets as text.
declare module "@xyflow/react/dist/style.css" {
	const css: string;
	export { css as default };
}

declare module "@petrus/net-viewer-react/style.css" {
	const css: string;
	export { css as default };
}
