// Planted defect, appended to the real packages/petri-net/src/index.ts: one `export *` drags the storage adapter in.
// Reaches 16 petri-net, 25 net-analysis, 30 net-text, 36 net-play, 50 net-check, 31 runtime and 43 drivers files: one above each budget.
export * from "./storage.ts";
