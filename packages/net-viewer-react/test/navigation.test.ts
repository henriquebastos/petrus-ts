// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, test } from "vitest";
import { useNavigation } from "../src/navigation.ts";
import { manualTimer, recordingOf } from "./fixture.ts";

test("a new live position pulses at the same cursor without a persisted sequence", () => {
	const { timer } = manualTimer();
	const run = recordingOf(2);
	const { result, rerender, unmount } = renderHook(
		(livePosition: number) =>
			useNavigation(
				run.frames
					.slice(-1)
					.map((frame) => ({ ...frame, livePosition, ...(livePosition === 2 ? { seq: 13 } : {}) })),
				true,
				timer,
			),
		{ initialProps: 1 },
	);
	try {
		expect(result.current.pulse).toBe(0);
		rerender(2);
		expect(result.current).toMatchObject({ cursor: 0, since: 0, pulse: 1 });
		rerender(2);
		expect(result.current.pulse).toBe(1);
		rerender(3);
		expect(result.current.pulse).toBe(2);
	} finally {
		unmount();
	}
});

test("withdrawing the feed keeps the latest frame after a window slide", () => {
	const { timer } = manualTimer();
	const { frames } = recordingOf(3);
	const { result, rerender, unmount } = renderHook(
		({ start, live }) =>
			useNavigation(
				frames.map((frame, index) => ({ ...frame, livePosition: start + index })),
				live,
				timer,
			),
		{ initialProps: { start: 1, live: true } },
	);
	try {
		rerender({ start: 2, live: true });
		expect(result.current.cursor).toBe(2);
		rerender({ start: 2, live: false });
		expect(result.current).toMatchObject({ cursor: 2, following: false });
	} finally {
		unmount();
	}
});

test("a local position is not a stored revision with the same number", () => {
	const { timer } = manualTimer();
	const { frames } = recordingOf(3);
	const mixed = frames.map((frame, index) =>
		index === 1 ? { ...frame, livePosition: 1 } : { ...frame, seq: index + 1 },
	);
	const { result, unmount } = renderHook(() => useNavigation(mixed, true, timer));
	try {
		act(() => {
			result.current.go(1);
		});
		expect(result.current.cursor).toBe(1);
	} finally {
		unmount();
	}
});

test("withdrawing live keeps the selected revision when an earlier frame appears", () => {
	const { timer } = manualTimer();
	const frames = recordingOf(3).frames.map((frame, index) => ({ ...frame, seq: 11 + 2 * index }));
	const active = frames.slice(1).map((frame, index) => ({ ...frame, livePosition: 1 + index }));
	for (const tail of [true, false]) {
		const { result, rerender, unmount } = renderHook(
			(live: boolean) => useNavigation(live ? active : frames, live, timer),
			{ initialProps: true },
		);
		try {
			if (!tail)
				act(() => {
					result.current.go(0);
				});
			rerender(false);
			expect(result.current.cursor).toBe(tail ? 2 : 1);
		} finally {
			unmount();
		}
	}
});

test("prepending older frames never replays the selected revision", () => {
	const { timer } = manualTimer();
	const frames = recordingOf(3).frames.map((frame, index) => ({ ...frame, seq: 11 + 2 * index }));
	for (const tail of [true, false]) {
		const { result, rerender, unmount } = renderHook(
			(start: number) => useNavigation(frames.slice(start), true, timer),
			{ initialProps: 1 },
		);
		try {
			if (!tail)
				act(() => {
					result.current.go(0);
				});
			const before = result.current.pulse;
			rerender(0);
			expect(result.current.cursor).toBe(tail ? 2 : 1);
			expect(result.current.pulse).toBe(before);
		} finally {
			unmount();
		}
	}
});

test.each([1, 2])("an offline recording without positions keeps cursor %i when live ends", (cursor) => {
	const { timer } = manualTimer();
	const { frames } = recordingOf(3);
	const active = frames.map((frame, index) => ({
		...frame,
		livePosition: index + 1,
		...(index === 0 ? {} : { seq: 9 + 4 * index }),
	}));
	const { result, rerender, unmount } = renderHook(
		(live: boolean) => useNavigation(live ? active : frames, live, timer),
		{ initialProps: true },
	);
	try {
		if (cursor < 2) {
			act(() => {
				result.current.go(cursor);
			});
		}
		rerender(false);
		expect(result.current).toMatchObject({ cursor, following: false });
	} finally {
		unmount();
	}
});

test.each([true, false])(
	"a recovered sequence keeps the same selection without an extra pulse (following: %s)",
	(tail) => {
		const { timer } = manualTimer();
		const frames = recordingOf(3).frames.map((frame, index) => ({ ...frame, seq: 11 + 2 * index }));
		const active = frames.slice(1, tail ? 2 : 3).map((frame, index) => ({ ...frame, livePosition: index + 1 }));
		const unnumbered = active.map(({ seq, ...frame }) => frame);
		const { result, rerender, unmount } = renderHook(
			(stage: string) =>
				useNavigation(
					stage === "recorded" ? frames : stage === "exact" ? active : unnumbered,
					stage !== "recorded",
					timer,
				),
			{ initialProps: "unnumbered" },
		);
		try {
			if (!tail) {
				act(() => {
					result.current.go(0);
				});
			}
			rerender("exact");
			expect(result.current).toMatchObject({ cursor: 0, pulse: 0 });
			rerender("recorded");
			expect(result.current).toMatchObject({ cursor: 1, pulse: 0 });
		} finally {
			unmount();
		}
	},
);
