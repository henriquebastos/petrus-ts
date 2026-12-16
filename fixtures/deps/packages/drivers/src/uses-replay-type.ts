// Planted defect: drivers must not import runtime-replay (even type-only).
import type { runtimeReplay } from "../../runtime-replay/src/index.ts";
export type ReplayTag = typeof runtimeReplay;
