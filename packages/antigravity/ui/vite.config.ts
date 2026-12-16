import type { Plugin, UserConfig } from "vite";
import { defineConfig } from "vite";

/**
 * Antigravity's aux-pane SafeContentFrame loads classic `<script src>` and `<link rel="stylesheet" href>` assets,
 * while dropping `<script type="module" crossorigin>` and `<link crossorigin>`. Emit a classic IIFE bundle and
 * place it after `preload.js` inside `<body>`.
 */
function antigravityClassicHtml(): Plugin {
	return {
		name: "antigravity-classic-html",
		transformIndexHtml: {
			order: "post",
			handler(html) {
				let bundleTag = "";
				const withoutModule = html
					.replace(
						/<script\s+type="module"\s+crossorigin\s+src="([^"]+)"><\/script>\s*/u,
						(_match, src: string) => {
							bundleTag = `<script src="${src}"></script>`;
							return "";
						},
					)
					.replace(
						/<link\s+rel="stylesheet"\s+crossorigin\s+href="([^"]+)">/u,
						'<link rel="stylesheet" href="$1">',
					);
				return bundleTag === "" ? withoutModule : withoutModule.replace("</body>", `\t\t${bundleTag}\n\t</body>`);
			},
		},
	};
}

const config: UserConfig = defineConfig({
	base: "./",
	plugins: [antigravityClassicHtml()],
	build: {
		outDir: "../dist/ui",
		emptyOutDir: true,
		cssCodeSplit: false,
		rolldownOptions: {
			output: {
				format: "iife",
				name: "PetrusControlPanel",
				codeSplitting: false,
			},
		},
	},
});

// eslint-disable-next-line no-restricted-syntax -- Vite requires a default export from vite.config.ts.
export default config;
