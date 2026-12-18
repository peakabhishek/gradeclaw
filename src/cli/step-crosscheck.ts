import { createVisionAdapter, runCrosscheck } from "../core/index.js";
import { getLobsterArgs, readStdinJson } from "./common.js";

const prev = (await readStdinJson<{ batchDir?: string; provider?: string }>()) ?? {};
const args = getLobsterArgs();
const batchDir = prev.batchDir ?? args.batchDir ?? "./runs/batch-1";
const provider = prev.provider ?? args.provider ?? "gemini";
const adapter = createVisionAdapter(provider);

const crosscheck = await runCrosscheck({ batchDir, adapter });

console.log(
  JSON.stringify({
    batchId: crosscheck.batchId,
    batchDir,
    modelCalls: crosscheck.modelCalls,
    estimatedCostUsd: crosscheck.estimatedCostUsd,
    totalFlags: crosscheck.flags.length,
    highPriorityFlags: crosscheck.flags.filter((f) => f.priority === "high").length,
    flags: crosscheck.flags,
  }),
);
