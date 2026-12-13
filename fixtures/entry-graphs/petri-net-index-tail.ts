// Planted defect, appended to the real packages/petri-net/src/index.ts: one `export *` drags the storage adapter in.
// With step order, this reaches 17 petri-net files and 32 runtime files: one above each budget.
export * from "./storage.ts";
