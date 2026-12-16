// Planted defect, appended to the real packages/petri-net/src/index.ts: one `export *` drags the storage adapter in.
// Reaches 17 petri-net, 26 net-analysis, 31 net-text, 37 net-play, 51 net-check, 32 runtime and 44 drivers files: one above each budget.
export * from "./storage.ts";
