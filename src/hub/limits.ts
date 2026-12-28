// Hub-side bounds. Node calls use the existing Gateway operation deadline
// (15 s) plus bounded overhead; the Hub deadline fits the longest bounded node
// call without unbounded waiting.
export const HUB_OPERATION_DEADLINE_MS = 30_000;
export const HUB_PROBE_DEADLINE_MS = 5_000;
export const HUB_PER_NODE_CONCURRENCY = 4;
export const HUB_TOTAL_CONCURRENCY = 16;
export const HUB_PROBE_CONCURRENCY = 8;
