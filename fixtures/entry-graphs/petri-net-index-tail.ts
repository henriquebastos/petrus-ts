// Planted defect, appended to the real packages/petri-net/src/index.ts: one `export *` drags the storage adapter in.
// Reaches 18 petri-net, 28 net-analysis, 32 net-text, 38 net-play, 53 net-check, 28 runtime and 40 drivers files: one above each budget.
export * from "./storage.ts";
