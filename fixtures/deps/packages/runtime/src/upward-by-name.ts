// Planted defect: runtime imports a higher package by its name, resolved through its package.json "exports".
import { runtimeReplay } from "@fixture/runtime-replay";

export const upward = runtimeReplay;
