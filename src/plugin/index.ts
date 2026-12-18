import { join } from "node:path";
import { Type } from "typebox";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  appendAuditLog,
  applyTeacherDecision,
  approveBatch,
  checkPathAllowed,
  checkUsageBudget,
  createVisionAdapter,
  exportBatchReport,
  getAuditLogPath,
  getReviewQueue,
  gradeSingleScript,
  ingestBatch,
  readBatchStateIfExists,
  runCrosscheck,
} from "../core/index.js";

const GRADECLAW_TOOLS = [
  "exam_ingest",
  "exam_grade_script",
  "exam_crosscheck",
  "exam_review_queue",
  "exam_export_report",
] as const;

const PATH_PARAM_KEYS = ["scriptsDir", "rubricPath", "scriptId", "batchDir", "workspaceDir", "flagId"] as const;

function getAuditTarget(params: Record<string, unknown> | undefined): string {
  const batchDir = typeof params?.batchDir === "string" ? params.batchDir : "";
  if (batchDir) return getAuditLogPath(batchDir);
  return process.env.GRADECLAW_AUDIT_PATH ?? join(process.cwd(), "runs", "plugin-audit.jsonl");
}

function asTextResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

export default definePluginEntry({
  id: "gradeclaw",
  name: "GradeClaw",
  description:
    "Exam-grading and teacher-review workflow for OpenClaw with PII guardrails, second-pass crosscheck, rubric calibration memory, and Lobster checkpoints.",
  register(api) {
    const cfg = (api.pluginConfig ?? {}) as {
      workspaceDir?: string;
      maxModelCallsPerBatch?: number;
      maxCostUsdPerBatch?: number;
      model?: string;
    };

    api.registerTool({
      name: "exam_ingest",
      label: "Ingest exam batch",
      description:
        "Validate rubric and scanned script folder, enforce the PII/filename allowlist, normalise pages, and write batch-manifest.json and batch state.",
      parameters: Type.Object({
        batchDir: Type.String({ description: "Directory where batch manifest, grades, and audit logs will be stored." }),
        scriptsDir: Type.String({ description: "Folder containing scanned student script subdirectories or page images." }),
        rubricPath: Type.String({ description: "Path to the structured rubric.json file." }),
        workspaceDir: Type.Optional(Type.String({ description: "OpenClaw workspace directory holding MEMORY.md." })),
        batchId: Type.Optional(Type.String({ description: "Optional explicit batch identifier." })),
        scriptFilter: Type.Optional(
          Type.Array(Type.String(), { description: "Optional list of script IDs to include (e.g. ['Student_1'])." }),
        ),
        maxModelCalls: Type.Optional(Type.Number({ description: "Override per-batch model-call cap." })),
        maxCostUsd: Type.Optional(Type.Number({ description: "Override per-batch estimated USD cost cap." })),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as {
          batchDir: string;
          scriptsDir: string;
          rubricPath: string;
          workspaceDir?: string;
          batchId?: string;
          scriptFilter?: string[];
          maxModelCalls?: number;
          maxCostUsd?: number;
        };
        const out = ingestBatch({
          batchDir: params.batchDir,
          scriptsDir: params.scriptsDir,
          rubricPath: params.rubricPath,
          workspaceDir: params.workspaceDir ?? cfg.workspaceDir ?? process.cwd(),
          batchId: params.batchId,
          scriptFilter: params.scriptFilter,
          maxModelCalls: params.maxModelCalls ?? cfg.maxModelCallsPerBatch,
          maxCostUsd: params.maxCostUsd ?? cfg.maxCostUsdPerBatch,
        });
        return asTextResult({
          batchId: out.manifest.batchId,
          scripts: out.manifest.scripts.map((s) => ({ scriptId: s.scriptId, pages: s.pages.length })),
          rubricQuestions: out.rubric.questions.length,
          totalMarks: out.rubric.totalMarks,
          manifestPath: out.manifestPath,
        });
      },
    });

    api.registerTool({
      name: "exam_grade_script",
      label: "Grade exam script",
      description:
        "Grade a single ingested student script against the rubric and active MEMORY.md teacher calibration rules into strict JSON.",
      parameters: Type.Object({
        batchDir: Type.String({ description: "Ingested batch directory." }),
        scriptId: Type.String({ description: "Script identifier (e.g. Student_1)." }),
        provider: Type.Optional(Type.String({ description: "Vision adapter provider: 'gemini' (default) or 'mock'." })),
        model: Type.Optional(Type.String({ description: "Optional model override (default: gemini-3.1-flash-lite)." })),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as {
          batchDir: string;
          scriptId: string;
          provider?: string;
          model?: string;
        };
        const adapter = createVisionAdapter(params.provider ?? "gemini", params.model ?? cfg.model);
        const result = await gradeSingleScript({
          batchDir: params.batchDir,
          scriptId: params.scriptId,
          adapter,
        });
        return asTextResult({
          batchId: result.batchId,
          scriptId: result.scriptId,
          model: result.model,
          computedTotal: result.computedTotal,
          maxTotal: result.maxTotal,
          sumMismatch: result.sumMismatch,
          latencyMs: result.latencyMs,
          estimatedCostUsd: result.estimatedCostUsd,
          calibrationRulesLoaded: result.calibrationRulesUsed.map((r) => r.id),
          lowConfidenceCount: result.questions.filter((q) => q.confidence < 0.8).length,
        });
      },
    });

    api.registerTool({
      name: "exam_crosscheck",
      label: "Crosscheck flagged answers",
      description:
        "Run second-pass verification only on flagged answers (confidence < 0.80, illegible, borderline partial credit, or sum mismatches) and build the prioritised teacher review queue.",
      parameters: Type.Object({
        batchDir: Type.String({ description: "Batch directory containing pass-1 grades." }),
        provider: Type.Optional(Type.String({ description: "Vision adapter provider: 'gemini' (default) or 'mock'." })),
        model: Type.Optional(Type.String({ description: "Optional model override." })),
        confidenceThreshold: Type.Optional(Type.Number({ description: "Confidence threshold below which answers are flagged (default 0.80)." })),
        maxFlagsPerScript: Type.Optional(Type.Number({ description: "Max flagged items verified per script (default 8)." })),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as {
          batchDir: string;
          provider?: string;
          model?: string;
          confidenceThreshold?: number;
          maxFlagsPerScript?: number;
        };
        const adapter = createVisionAdapter(params.provider ?? "gemini", params.model ?? cfg.model);
        const result = await runCrosscheck({
          batchDir: params.batchDir,
          adapter,
          confidenceThreshold: params.confidenceThreshold,
          maxFlagsPerScript: params.maxFlagsPerScript,
        });
        return asTextResult(result);
      },
    });

    api.registerTool({
      name: "exam_review_queue",
      label: "Teacher review queue",
      description:
        "List pending teacher review flags, apply a teacher decision (approve, adjust_marks, add_note) and optionally persist a rubric calibration rule to OpenClaw MEMORY.md, or approve the whole batch (action 'approve_batch') once crosscheck is done and no high-priority flags remain pending.",
      parameters: Type.Object({
        batchDir: Type.String({ description: "Batch directory." }),
        mode: Type.Optional(Type.String({ description: "'list' (default) or 'decide'." })),
        flagId: Type.Optional(Type.String({ description: "Flag ID (e.g. Student_1:Q1) when mode is 'decide'." })),
        action: Type.Optional(Type.String({ description: "'approve', 'adjust_marks', 'add_note', or 'approve_batch' (explicit teacher approval of the whole batch, required before export)." })),
        finalMark: Type.Optional(Type.Number({ description: "Final mark when adjusting marks." })),
        note: Type.Optional(Type.String({ description: "Teacher note explaining the decision." })),
        calibrationRule: Type.Optional(
          Type.String({ description: "Optional rubric calibration rule to save in MEMORY.md for future batches." }),
        ),
        calibrationScope: Type.Optional(
          Type.String({ description: "Question scope for the calibration rule (e.g. Q22 or ALL)." }),
        ),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as {
          batchDir: string;
          mode?: string;
          flagId?: string;
          action?: "approve" | "adjust_marks" | "add_note" | "approve_batch";
          finalMark?: number;
          note?: string;
          calibrationRule?: string;
          calibrationScope?: string;
        };
        if (params.action === "approve_batch" || params.mode === "approve_batch") {
          return asTextResult(
            approveBatch({ batchDir: params.batchDir, note: params.note, via: "review_tool" }),
          );
        }
        if (params.mode === "decide" || params.flagId) {
          if (!params.flagId || !params.action) {
            throw new Error("Both flagId and action are required when recording a teacher decision.");
          }
          const out = applyTeacherDecision({
            batchDir: params.batchDir,
            flagId: params.flagId,
            action: params.action as "approve" | "adjust_marks" | "add_note",
            finalMark: params.finalMark,
            note: params.note,
            calibrationRule: params.calibrationRule,
            calibrationScope: params.calibrationScope,
          });
          return asTextResult(out);
        }
        return asTextResult(getReviewQueue(params.batchDir));
      },
    });

    api.registerTool({
      name: "exam_export_report",
      label: "Export exam report",
      description:
        "Generate final self-contained HTML teacher review report, gradebook CSV, and class misconception summary. Refuses to export unless crosscheck has completed, the teacher has explicitly approved the batch, and no high-priority flags remain unresolved. There is no bypass.",
      parameters: Type.Object({
        batchDir: Type.String({ description: "Batch directory." }),
      }),
      async execute(_id, rawParams) {
        const params = rawParams as { batchDir: string };
        const artifacts = exportBatchReport({ batchDir: params.batchDir });
        return asTextResult(artifacts);
      },
    });

    // Native before_tool_call hook: enforces PII/filename guardrail, per-batch call/cost cap, and append-only audit.jsonl
    api.on(
      "before_tool_call",
      (event) => {
        const params = (event.params ?? {}) as Record<string, unknown>;
        const auditPath = getAuditTarget(params);

        // 1. PII / excluded filename guardrail across all path-like arguments
        for (const key of PATH_PARAM_KEYS) {
          const val = params[key];
          if (typeof val === "string") {
            const check = checkPathAllowed(val);
            if (!check.allowed) {
              appendAuditLog(auditPath, {
                source: "plugin_hook",
                event: "before_tool_call_blocked",
                tool: event.toolName,
                guardrail: "pii_blocklist",
                param: key,
                value: val,
                reason: check.reason,
              });
              return { block: true, blockReason: check.reason };
            }
          }
        }
        if (Array.isArray(params.scriptFilter)) {
          for (const item of params.scriptFilter) {
            if (typeof item === "string") {
              const check = checkPathAllowed(item);
              if (!check.allowed) {
                appendAuditLog(auditPath, {
                source: "plugin_hook",
                  event: "before_tool_call_blocked",
                  tool: event.toolName,
                  guardrail: "pii_blocklist",
                  param: "scriptFilter",
                  value: item,
                  reason: check.reason,
                });
                return { block: true, blockReason: check.reason };
              }
            }
          }
        }

        // 2. Per-batch model-call & estimated-USD cost cap on model-calling tools
        if (
          (event.toolName === "exam_grade_script" || event.toolName === "exam_crosscheck") &&
          typeof params.batchDir === "string"
        ) {
          const state = readBatchStateIfExists(params.batchDir);
          if (state) {
            const budget = checkUsageBudget(state.usage, state.manifest.guardrails, 1);
            if (!budget.allowed) {
              appendAuditLog(auditPath, {
                source: "plugin_hook",
                event: "before_tool_call_blocked",
                tool: event.toolName,
                guardrail: budget.code,
                usage: state.usage,
                limits: state.manifest.guardrails,
                reason: budget.reason,
              });
              return { block: true, blockReason: budget.reason };
            }
          }
        }

        // 3. Append-only audit log of every allowed GradeClaw tool invocation
        appendAuditLog(auditPath, {
                source: "plugin_hook",
          event: "before_tool_call_allowed",
          tool: event.toolName,
          batchDir: typeof params.batchDir === "string" ? params.batchDir : undefined,
          scriptId: typeof params.scriptId === "string" ? params.scriptId : undefined,
          flagId: typeof params.flagId === "string" ? params.flagId : undefined,
        });
        return;
      },
      { matcher: [...GRADECLAW_TOOLS], priority: 50 },
    );
  },
});
