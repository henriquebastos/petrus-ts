import type { ReactElement } from "react";
import { useEffect, useState } from "react";

const themes = ["system", "mocha", "latte"] as const;

/** `system` follows the colour preference of the reader's system. Mocha is dark and Latte is light. */
export type ViewerTheme = (typeof themes)[number];

const glyphs: Readonly<Record<ViewerTheme, string>> = { system: "◐", mocha: "☾", latte: "☀" };

/** The document keeps the choice, so it outlives a viewer that a host mounts again for another recording. */
function chosenTheme(): ViewerTheme {
	const chosen = document.documentElement.getAttribute("data-theme");
	return themes.find((theme) => theme === chosen) ?? "system";
}

/** The reader's theme and a function that moves to the next one: system, Mocha, Latte. */
export function useTheme(embedded: boolean): readonly [ViewerTheme, () => void] {
	const [theme, setTheme] = useState<ViewerTheme>(embedded ? "system" : chosenTheme);
	useEffect(() => {
		if (embedded) return;
		if (theme === "system") document.documentElement.removeAttribute("data-theme");
		else document.documentElement.setAttribute("data-theme", theme);
	}, [embedded, theme]);
	return [
		theme,
		() => {
			setTheme(themes[(themes.indexOf(theme) + 1) % themes.length] ?? "system");
		},
	];
}

/** One button that names the current theme and moves to the next. */
export function ThemeToggle({
	theme,
	onNext,
}: {
	readonly theme: ViewerTheme;
	readonly onNext: () => void;
}): ReactElement {
	return (
		<button
			type="button"
			className="header-button"
			aria-label={`Theme: ${theme}`}
			title={`Theme: ${theme}. Click for the next.`}
			onClick={onNext}
		>
			{glyphs[theme]}
		</button>
	);
}
