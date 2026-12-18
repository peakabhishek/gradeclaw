import { createVisionAdapter, gradeSingleScript } from "../core/index.js";
import { getLobsterArgs, readStdinJson } from "./common.js";

const prev = (await readStdinJson<{ batchDir?: string; scripts?: string[] }>()) ?? {};
const args = getLobsterArgs();
const batchDir = prev.batchDir ?? args.batchDir ?? "./runs/batch-1";
const provider = args.provider || "gemini";
const adapter = createVisionAdapter(provider);

const scripts = prev.scripts ?? [];
const results = [];
for (const scriptId of scripts) {
  const res = await gradeSingleScript({ batchDir, scriptId, adapter });
  results.push({
    scriptId: res.scriptId,
    model: res.model,
    computedTotal: res.computedTotal,
    maxTotal: res.maxTotal,
    sumMismatch: res.sumMismatch,
    latencyMs: res.latencyMs,
    estimatedCostUsd: res.estimatedCostUsd,
    calibrationRulesLoaded: res.calibrationRulesUsed.map((r) => r.id),
    calibrationRulesApplied: [...new Set(res.questions.flatMap((q) => q.appliedCalibrationRules))],
  });
}

console.log(JSON.stringify({ batchDir, provider, graded: results }));
