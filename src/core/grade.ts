import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  appendAuditLog,
  assertPathAllowed,
  getAuditLogPath,
  GuardrailError,
  reserveUsageBudget,
  settleUsageReservation,
} from "./guardrails.js";
import { loadRubric } from "./ingest.js";
import { loadCalibrationRules } from "./memory.js";
import type { BatchState, ScriptGradeResult } from "./types.js";
import type { VisionGraderAdapter } from "./vision.js";

export interface GradeScriptInput {
  batchDir: string;
  scriptId: string;
  adapter: VisionGraderAdapter;
}

export function loadBatchState(batchDir: string): BatchState {
  const statePath = join(resolve(batchDir), "batch-state.json");
  return JSON.parse(readFileSync(statePath, "utf8")) as BatchState;
}

export function saveBatchState(batchDir: string, state: BatchState): string {
  const statePath = join(resolve(batchDir), "batch-state.json");
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");
  return statePath;
}

export async function gradeSingleScript(input: GradeScriptInput): Promise<ScriptGradeResult> {
  const batchDir = resolve(input.batchDir);
  try {
    return await gradeSingleScriptInner(input);
  } catch (err) {
    if (err instanceof GuardrailError) {
      appendAuditLog(getAuditLogPath(batchDir), {
        event: "guardrail_blocked",
        stage: "exam_grade_script",
        guardrail: err.code,
        scriptId: input.scriptId,
        reason: err.message,
      });
    }
    throw err;
  }
}

async function gradeSingleScriptInner(input: GradeScriptInput): Promise<ScriptGradeResult> {
  const batchDir = resolve(input.batchDir);
  assertPathAllowed(batchDir);
  assertPathAllowed(input.scriptId);

  const state = loadBatchState(batchDir);
  const scriptEntry = state.manifest.scripts.find((s) => s.scriptId === input.scriptId);
  if (!scriptEntry) {
    throw new Error(`Script "${input.scriptId}" not found in batch manifest ${state.manifest.batchId}.`);
  }

  for (const page of scriptEntry.pages) {
    assertPathAllowed(page);
  }

  // Pre-call reservation: reserve 1 call + estimated USD BEFORE calling the model, and persist it.
  const reservation = reserveUsageBudget(state.usage, state.manifest.guardrails, 1);
  saveBatchState(batchDir, state);
  appendAuditLog(getAuditLogPath(batchDir), {
    event: "model_call_reserved",
    stage: "exam_grade_script",
    batchId: state.manifest.batchId,
    scriptId: scriptEntry.scriptId,
    reservedCostUsd: reservation.reservedCostUsd,
    usage: state.usage,
    limits: state.manifest.guardrails,
  });

  const rubric = loadRubric(state.manifest.rubricPath);
  const calibrationRules = loadCalibrationRules(state.manifest.workspaceDir);

  let response;
  try {
    response = await input.adapter.gradeScript({
      scriptId: scriptEntry.scriptId,
      pagePaths: scriptEntry.pages,
      rubric,
      calibrationRules,
    });
  } catch (err) {
    // Failed call still counts as a call; release only the cost reservation.
    settleUsageReservation(state.usage, reservation.reservedCostUsd, 0);
    saveBatchState(batchDir, state);
    throw err;
  }

  const computedTotal = Number(
    response.questions.reduce((sum, q) => sum + q.mark, 0).toFixed(2),
  );
  const reportedTotal = Number(response.reportedTotal.toFixed(2));
  const sumMismatch = Math.abs(computedTotal - reportedTotal) > 0.01;

  const result: ScriptGradeResult = {
    batchId: state.manifest.batchId,
    scriptId: scriptEntry.scriptId,
    model: response.model,
    gradedAt: new Date().toISOString(),
    latencyMs: response.latencyMs,
    inputTokens: response.inputTokens,
    outputTokens: response.outputTokens,
    estimatedCostUsd: response.estimatedCostUsd,
    calibrationRulesUsed: calibrationRules,
    questions: response.questions,
    computedTotal,
    reportedTotal,
    maxTotal: rubric.totalMarks,
    sumMismatch,
  };

  settleUsageReservation(state.usage, reservation.reservedCostUsd, response.estimatedCostUsd);
  state.grades[scriptEntry.scriptId] = result;
  // A (re-)grade invalidates any earlier crosscheck and teacher batch approval.
  state.crosscheckDone = false;
  state.teacherApproved = false;
  delete state.teacherApproval;

  mkdirSync(join(batchDir, "grades"), { recursive: true });
  writeFileSync(
    join(batchDir, "grades", `${scriptEntry.scriptId}.json`),
    JSON.stringify(result, null, 2) + "\n",
    "utf8",
  );
  saveBatchState(batchDir, state);

  const appliedRuleIds = [
    ...new Set(result.questions.flatMap((q) => q.appliedCalibrationRules)),
  ];

  appendAuditLog(getAuditLogPath(batchDir), {
    event: "exam_grade_script",
    batchId: state.manifest.batchId,
    scriptId: scriptEntry.scriptId,
    model: result.model,
    latencyMs: result.latencyMs,
    estimatedCostUsd: result.estimatedCostUsd,
    computedTotal: result.computedTotal,
    maxTotal: result.maxTotal,
    sumMismatch: result.sumMismatch,
    calibrationRulesLoaded: calibrationRules.map((r) => r.id),
    calibrationRulesApplied: appliedRuleIds,
  });

  return result;
}
