import type { ReactElement } from "react";
import { useEffect, useState } from "react";

/** Supported Control Panel themes: Antigravity host tokens (default), Catppuccin Mocha/Latte, or OS system. */
const PANEL_THEMES = ["antigravity", "mocha", "latte", "system"] as const;

/** A selectable theme of the Control Panel. */
type PanelTheme = (typeof PANEL_THEMES)[number];

/** Detected light/dark polarity of Antigravity's `--background` token. */
type HostScheme = "dark" | "light" | "system";

const STORAGE_KEY = "petrus.panel.theme";

const THEME_LABELS: Readonly<Record<PanelTheme, string>> = {
	antigravity: "Antigravity",
	mocha: "Catppuccin Mocha",
	latte: "Catppuccin Latte",
	system: "System",
};

function isPanelTheme(value: string | null): value is PanelTheme {
	return value !== null && PANEL_THEMES.some((item) => item === value);
}

function readStoredTheme(): PanelTheme {
	try {
		const saved = window.localStorage.getItem(STORAGE_KEY);
		return isPanelTheme(saved) ? saved : "antigravity";
	} catch {
		return "antigravity";
	}
}

function writeStoredTheme(theme: PanelTheme): void {
	try {
		window.localStorage.setItem(STORAGE_KEY, theme);
	} catch {
		// Sandboxed iframes without storage access fall back to in-memory selection.
	}
}

function parseHexChannel(hex: string, index: number, width: number): number {
	const raw = hex.slice(index, index + width);
	return Number.parseInt(width === 1 ? `${raw}${raw}` : raw, 16);
}

function parseHexRgb(text: string): readonly [number, number, number] | undefined {
	const hex = text.slice(1);
	if (hex.length === 3 || hex.length === 4) {
		return [parseHexChannel(hex, 0, 1), parseHexChannel(hex, 1, 1), parseHexChannel(hex, 2, 1)];
	}
	if (hex.length === 6 || hex.length === 8) {
		return [parseHexChannel(hex, 0, 2), parseHexChannel(hex, 2, 2), parseHexChannel(hex, 4, 2)];
	}
	return undefined;
}

function parseRgbFunc(text: string): readonly [number, number, number] | undefined {
	const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(text);
	if (match === null) {
		return undefined;
	}
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseRgb(color: string): readonly [number, number, number] | undefined {
	const trimmed = color.trim();
	return trimmed.startsWith("#") ? parseHexRgb(trimmed) : parseRgbFunc(trimmed);
}

/** Classifies a CSS colour string (`#hex` or `rgb(...)`) as `"dark"` or `"light"` by relative luminance. */
function schemeOfColor(color: string | undefined): HostScheme | undefined {
	if (color === undefined || color.trim() === "") {
		return undefined;
	}
	const rgb = parseRgb(color);
	if (rgb === undefined) {
		return undefined;
	}
	const luminance = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
	return luminance < 0.5 ? "dark" : "light";
}

function readHostBackground(): string {
	return document.documentElement.style.getPropertyValue("--background").trim();
}

function isThemeChangeMessage(data: unknown): data is {
	readonly type: "theme-change";
	readonly payload?: { readonly cssVariables?: Readonly<Record<string, unknown>> };
} {
	return typeof data === "object" && data !== null && "type" in data && data.type === "theme-change";
}

function backgroundFromMessage(data: unknown): string | undefined {
	if (!isThemeChangeMessage(data)) {
		return undefined;
	}
	const value = data.payload?.cssVariables?.["--background"];
	return typeof value === "string" ? value : undefined;
}

function hostRootTheme(hostScheme: HostScheme): "mocha" | "latte" | null {
	if (hostScheme === "dark") {
		return "mocha";
	}
	return hostScheme === "light" ? "latte" : null;
}

function rootThemeFor(theme: PanelTheme, hostScheme: HostScheme): "mocha" | "latte" | null {
	if (theme === "mocha" || theme === "latte") {
		return theme;
	}
	return theme === "antigravity" ? hostRootTheme(hostScheme) : null;
}

function applyRootTheme(theme: PanelTheme, hostScheme: HostScheme): void {
	const rootTheme = rootThemeFor(theme, hostScheme);
	if (rootTheme === null) {
		document.documentElement.removeAttribute("data-theme");
	} else {
		document.documentElement.setAttribute("data-theme", rootTheme);
	}
}

/** Tracks the selected panel theme and Antigravity's live light/dark host scheme. */
export function usePanelTheme(): {
	readonly theme: PanelTheme;
	readonly hostScheme: HostScheme;
	readonly setTheme: (next: PanelTheme) => void;
} {
	const [theme, setThemeState] = useState<PanelTheme>(readStoredTheme);
	const [hostScheme, setHostScheme] = useState<HostScheme>(() => schemeOfColor(readHostBackground()) ?? "system");

	useEffect(() => {
		const onMessage = (event: MessageEvent): void => {
			const next = schemeOfColor(backgroundFromMessage(event.data));
			if (next !== undefined) {
				setHostScheme(next);
			}
		};
		window.addEventListener("message", onMessage);
		return () => {
			window.removeEventListener("message", onMessage);
		};
	}, []);

	useEffect(() => {
		applyRootTheme(theme, hostScheme);
	}, [theme, hostScheme]);

	const setTheme = (next: PanelTheme): void => {
		setThemeState(next);
		writeStoredTheme(next);
	};

	return { theme, hostScheme, setTheme };
}

/** Compact theme selector placed in the Control Panel header. */
export function ThemeSelect({
	theme,
	onTheme,
}: {
	readonly theme: PanelTheme;
	readonly onTheme: (next: PanelTheme) => void;
}): ReactElement {
	return (
		<select
			className="theme-select"
			aria-label="Theme"
			title="Control panel theme"
			value={theme}
			onChange={(event) => {
				const value = event.target.value;
				if (isPanelTheme(value)) {
					onTheme(value);
				}
			}}
		>
			{PANEL_THEMES.map((item) => (
				<option key={item} value={item}>
					{THEME_LABELS[item]}
				</option>
			))}
		</select>
	);
}
