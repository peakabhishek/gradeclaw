import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyTeacherDecision,
  approveBatch,
  BatchApprovalError,
  CalibrationRuleError,
  checkPathAllowed,
  clampLimits,
  ExportBlockedError,
  exportBatchReport,
  getAuditLogPath,
  gradeSingleScript,
  GuardrailError,
  HARD_MAX_ESTIMATED_USD,
  HARD_MAX_MODEL_CALLS,
  ingestBatch,
  loadBatchState,
  loadCalibrationRules,
  MAX_CALIBRATION_RULE_CHARS,
  MAX_CALIBRATION_RULES,
  MockVisionAdapter,
  RESERVED_COST_USD_PER_CALL,
  runCrosscheck,
  saveCalibrationRule,
} from "../core/index.js";
import pluginEntry from "../plugin/index.js";

const SAMPLE_ROOT = resolve("samples/anna-university-cc-by-4");
const SAMPLE_RUBRIC = join(SAMPLE_ROOT, "rubric.json");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d && existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
});

type Tool = { name: string; parameters?: unknown; execute: (id: string, params: unknown) => Promise<unknown> };
function pluginTools(): Tool[] {
  const tools: Tool[] = [];
  const api = { pluginConfig: {}, registerTool: (t: Tool) => tools.push(t), on: () => {} };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pluginEntry.register(api as any);
  return tools;
}

function readAudit(batchDir: string): Array<Record<string, unknown>> {
  return readFileSync(getAuditLogPath(batchDir), "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function prepareGradedBatch(opts: { maxModelCalls?: number; maxCostUsd?: number } = {}) {
  const tmp = makeTempDir("gradeclaw-fix-");
  const batchDir = join(tmp, "batch");
  ingestBatch({
    batchDir,
    scriptsDir: SAMPLE_ROOT,
    rubricPath: SAMPLE_RUBRIC,
    workspaceDir: join(tmp, "ws"),
    scriptFilter: ["Student_1"],
    ...opts,
  });
  const adapter = new MockVisionAdapter();
  await gradeSingleScript({ batchDir, scriptId: "Student_1", adapter });
  return { tmp, batchDir, adapter };
}

function resolveHighFlags(batchDir: string) {
  const state = loadBatchState(batchDir);
  for (const f of state.crosscheck?.flags ?? []) {
    if (f.priority === "high" && f.status === "pending") {
      applyTeacherDecision({ batchDir, flagId: f.flagId, action: "approve" });
    }
  }
}

describe("Export gate: crosscheckDone + teacherApproved (no bypass)", () => {
  it("rejects export before crosscheck", async () => {
    const { batchDir } = await prepareGradedBatch();
    expect(loadBatchState(batchDir).crosscheckDone).toBe(false);
    try {
      exportBatchReport({ batchDir });
      throw new Error("expected ExportBlockedError");
    } catch (err) {
      expect(err).toBeInstanceOf(ExportBlockedError);
      expect((err as ExportBlockedError).reasons).toContain("crosscheck_not_done");
    }
    expect(existsSync(join(batchDir, "exports"))).toBe(false);
  });

  it("rejects a direct exam_export_report tool call after crosscheck but without teacher approval", async () => {
    const { batchDir, adapter } = await prepareGradedBatch();
    await runCrosscheck({ batchDir, adapter });
    resolveHighFlags(batchDir);
    const st = loadBatchState(batchDir);
    expect(st.crosscheckDone).toBe(true);
    expect(st.teacherApproved).toBe(false);

    const exportTool = pluginTools().find((t) => t.name === "exam_export_report")!;
    // Even if a caller passes a legacy forceApprove flag, it must be ignored.
    await expect(exportTool.execute("t1", { batchDir, forceApprove: true })).rejects.toBeInstanceOf(
      ExportBlockedError,
    );
    expect(existsSync(join(batchDir, "exports", "report.html"))).toBe(false);
    const blocked = readAudit(batchDir).filter((e) => e.event === "exam_export_blocked");
    expect(blocked.at(-1)?.reasons).toContain("teacher_not_approved");
  });

  it("exam_export_report tool schema no longer exposes forceApprove", () => {
    const exportTool = pluginTools().find((t) => t.name === "exam_export_report")!;
    expect(JSON.stringify(exportTool.parameters)).not.toContain("forceApprove");
  });

  it("refuses batch approval while high-priority flags are pending", async () => {
    const { batchDir, adapter } = await prepareGradedBatch();
    const cc = await runCrosscheck({ batchDir, adapter });
    expect(cc.flags.some((f) => f.priority === "high")).toBe(true);
    expect(() => approveBatch({ batchDir })).toThrow(BatchApprovalError);
    expect(loadBatchState(batchDir).teacherApproved).toBe(false);
  });

  it("exports once crosscheck + teacher approval are done and high-priority flags are resolved", async () => {
    const { batchDir, adapter } = await prepareGradedBatch();
    await runCrosscheck({ batchDir, adapter });
    resolveHighFlags(batchDir);
    const review = pluginTools().find((t) => t.name === "exam_review_queue")!;
    await review.execute("t2", { batchDir, action: "approve_batch" });
    expect(loadBatchState(batchDir).teacherApproved).toBe(true);

    const exportTool = pluginTools().find((t) => t.name === "exam_export_report")!;
    await exportTool.execute("t3", { batchDir });
    expect(existsSync(join(batchDir, "exports", "report.html"))).toBe(true);
    expect(readAudit(batchDir).map((e) => e.event)).toContain("teacher_batch_approved");
  });

  it("revokes teacher approval if a decision changes afterwards or the script is re-graded", async () => {
    const { batchDir, adapter } = await prepareGradedBatch();
    const cc = await runCrosscheck({ batchDir, adapter });
    resolveHighFlags(batchDir);
    approveBatch({ batchDir });
    applyTeacherDecision({ batchDir, flagId: cc.flags[0].flagId, action: "add_note", note: "changed" });
    expect(loadBatchState(batchDir).teacherApproved).toBe(false);
    expect(() => exportBatchReport({ batchDir })).toThrow(ExportBlockedError);
  });
});

describe("PII guard hardening", () => {
  it("blocks symlinked folders and files that resolve to excluded PII paths", () => {
    const tmp = makeTempDir("gradeclaw-symlink-");
    const hidden = join(tmp, "Student_19");
    mkdirSync(hidden);
    writeFileSync(join(hidden, "Student_19_p3.jpg"), Buffer.from("fake"));
    writeFileSync(join(tmp, "Student_MCQ.csv"), "x");

    const linkDir = join(tmp, "clean_scripts");
    symlinkSync(hidden, linkDir, "dir");
    const linkFile = join(tmp, "notes.csv");
    symlinkSync(join(tmp, "Student_MCQ.csv"), linkFile, "file");

    expect(checkPathAllowed(linkDir).allowed).toBe(false);
    expect(checkPathAllowed(linkFile).allowed).toBe(false);

    expect(() =>
      ingestBatch({
        batchDir: join(tmp, "batch-a"),
        scriptsDir: linkDir,
        rubricPath: SAMPLE_RUBRIC,
        workspaceDir: join(tmp, "ws"),
      }),
    ).toThrow(GuardrailError);

    // Symlinked excluded folder nested inside an otherwise clean scripts root
    const root = join(tmp, "root");
    mkdirSync(root);
    cpSync(join(SAMPLE_ROOT, "Student_1"), join(root, "Student_1"), { recursive: true });
    symlinkSync(hidden, join(root, "Student_2"), "dir");
    expect(() =>
      ingestBatch({
        batchDir: join(tmp, "batch-b"),
        scriptsDir: root,
        rubricPath: SAMPLE_RUBRIC,
        workspaceDir: join(tmp, "ws"),
      }),
    ).toThrow(GuardrailError);
    const audit = readAudit(join(tmp, "batch-b"));
    expect(audit.some((e) => e.event === "guardrail_blocked" && e.source === "core")).toBe(true);
  });

  it("blocks generic roster patterns case-insensitively", () => {
    for (const p of ["/d/names.csv", "/d/NAMES.CSV", "/d/class_list.csv", "/d/Roll_List.csv", "/d/register_2026.xlsx", "/d/REGISTER.csv"]) {
      expect(checkPathAllowed(p).allowed).toBe(false);
    }
    expect(checkPathAllowed("/d/Student_1/Student_1_p1.jpg").allowed).toBe(true);
  });
});

describe("Caps: hard clamp + pre-call reservation", () => {
  it("clamps maxModelCalls and maxCostUsd to hard maxima at ingest", () => {
    expect(clampLimits({ maxModelCalls: 100000, maxCostUsd: 100000 })).toMatchObject({
      maxModelCalls: HARD_MAX_MODEL_CALLS,
      maxCostUsd: HARD_MAX_ESTIMATED_USD,
    });
    const tmp = makeTempDir("gradeclaw-clamp-");
    const out = ingestBatch({
      batchDir: join(tmp, "batch"),
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: join(tmp, "ws"),
      scriptFilter: ["Student_1"],
      maxModelCalls: 100000,
      maxCostUsd: 100000,
    });
    expect(out.manifest.guardrails).toEqual({ maxModelCalls: 50, maxCostUsd: 2 });
    expect(() => clampLimits({ maxModelCalls: Number.NaN })).toThrow(GuardrailError);
  });

  it("reserves estimated cost before the model call and blocks when spend + reservation would exceed the cap", async () => {
    // Cap below one reservation: the very first call must be blocked before the adapter runs.
    const tmp = makeTempDir("gradeclaw-reserve-");
    const batchDir = join(tmp, "batch");
    ingestBatch({
      batchDir,
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: join(tmp, "ws"),
      scriptFilter: ["Student_1"],
      maxCostUsd: RESERVED_COST_USD_PER_CALL / 2,
    });
    let called = 0;
    const inner = new MockVisionAdapter();
    const counting = {
      name: inner.name,
      gradeScript: (r: Parameters<MockVisionAdapter["gradeScript"]>[0]) => {
        called += 1;
        return inner.gradeScript(r);
      },
      crosscheckQuestions: (r: Parameters<MockVisionAdapter["crosscheckQuestions"]>[0]) =>
        inner.crosscheckQuestions(r),
    };
    await expect(gradeSingleScript({ batchDir, scriptId: "Student_1", adapter: counting })).rejects.toThrow(
      GuardrailError,
    );
    expect(called).toBe(0);
    expect(loadBatchState(batchDir).usage.modelCalls).toBe(0);

    // Reservation is persisted before the call and settled to actual cost afterwards.
    const ok = await prepareGradedBatch();
    const audit = readAudit(ok.batchDir);
    const reserved = audit.find((e) => e.event === "model_call_reserved");
    expect(reserved?.reservedCostUsd).toBe(RESERVED_COST_USD_PER_CALL);
    const usage = loadBatchState(ok.batchDir).usage;
    expect(usage.modelCalls).toBe(1);
    expect(usage.reservedCostUsd ?? 0).toBe(0);
  });
});

describe("MEMORY.md caps and ID collisions", () => {
  it("deduplicates identical rules and never reuses or duplicates CAL ids", () => {
    const ws = makeTempDir("gradeclaw-mem2-");
    const a = saveCalibrationRule(ws, { rule: "Award 0.5 for relevant keyword.", date: "2026-12-18" });
    const b = saveCalibrationRule(ws, { rule: "Deduct 0.5 for missing units.", date: "2026-12-18" });
    const dup = saveCalibrationRule(ws, { rule: "award 0.5 for relevant keyword.", date: "2026-12-18" });
    const c = saveCalibrationRule(ws, { rule: "Accept equivalent derivation.", date: "2026-12-18" });
    expect([a.rule.id, b.rule.id, c.rule.id]).toEqual(["CAL-001", "CAL-002", "CAL-003"]);
    expect(dup.deduplicated).toBe(true);
    expect(dup.rule.id).toBe("CAL-001");
    const ids = loadCalibrationRules(ws).map((r) => r.id);
    expect(ids).toEqual(["CAL-001", "CAL-002", "CAL-003"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("caps rule length at 300 chars and stored rules at 20", () => {
    const ws = makeTempDir("gradeclaw-mem3-");
    expect(() => saveCalibrationRule(ws, { rule: "x".repeat(MAX_CALIBRATION_RULE_CHARS + 1) })).toThrow(
      CalibrationRuleError,
    );
    for (let i = 0; i < MAX_CALIBRATION_RULES; i += 1) {
      saveCalibrationRule(ws, { rule: `Rule number ${i}`, date: "2026-12-18" });
    }
    expect(loadCalibrationRules(ws)).toHaveLength(MAX_CALIBRATION_RULES);
    expect(() => saveCalibrationRule(ws, { rule: "One rule too many" })).toThrow(CalibrationRuleError);
  });
});

describe("Lobster CLI path writes the same core audit trail", () => {
  it("runs the compiled CLI steps (mock provider) through review + approve + export with core-sourced audit events", async () => {
    execFileSync("npm", ["run", "build"], { stdio: "ignore" });
    const tmp = makeTempDir("gradeclaw-cli-");
    const batchDir = join(tmp, "batch");
    const env = {
      ...process.env,
      LOBSTER_ARGS_JSON: JSON.stringify({
        batchDir,
        scriptsDir: SAMPLE_ROOT,
        rubricPath: SAMPLE_RUBRIC,
        workspaceDir: join(tmp, "ws"),
        scriptFilter: "Student_1",
        provider: "mock",
      }),
    };
    const run = (script: string, stdin?: unknown, extraArgs: string[] = []) =>
      execFileSync("node", [resolve("dist/cli", script), ...extraArgs], {
        env,
        input: stdin === undefined ? "" : JSON.stringify(stdin),
        encoding: "utf8",
      });
    const ingest = JSON.parse(run("step-ingest.js"));
    const grade = JSON.parse(run("step-grade.js", ingest));
    const cc = JSON.parse(run("step-crosscheck.js", grade));
    const review = JSON.parse(run("step-review-queue.js", cc));
    expect(review.crosscheckDone ?? true).toBe(true);

    // Export before teacher approval must fail even with --from-lobster-approval while flags are pending.
    expect(() => run("step-export.js", review, ["--from-lobster-approval"])).toThrow();

    resolveHighFlags(batchDir);
    // Direct shell invocation WITHOUT --from-lobster-approval must STILL refuse export on an unapproved batch.
    expect(() => run("step-export.js", review)).toThrow();
    expect(loadBatchState(batchDir).teacherApproved).toBe(false);

    // Simulated Lobster resume --approve yes (passes --from-lobster-approval): records approval, then exports.
    const exported = JSON.parse(run("step-export.js", review, ["--from-lobster-approval"]));
    expect(existsSync(exported.reportHtmlPath)).toBe(true);

    const audit = readAudit(batchDir);
    const events = audit.map((e) => e.event);
    for (const ev of ["exam_ingest", "exam_grade_script", "exam_crosscheck", "exam_export_blocked", "teacher_batch_approved", "exam_export_report"]) {
      expect(events).toContain(ev);
    }
    expect(audit.every((e) => e.source === "core")).toBe(true);
    expect(audit.find((e) => e.event === "teacher_batch_approved")?.via).toBe("lobster_resume");
  }, 60000);
});

describe("Partial-batch export blocking", () => {
  it("refuses export with reason ungraded_scripts when 2 scripts are ingested but only 1 is graded", async () => {
    const tmp = makeTempDir("gradeclaw-partial-");
    const batchDir = join(tmp, "batch");
    ingestBatch({
      batchDir,
      scriptsDir: SAMPLE_ROOT,
      rubricPath: SAMPLE_RUBRIC,
      workspaceDir: join(tmp, "ws"),
      scriptFilter: ["Student_1", "Student_13"],
    });
    const adapter = new MockVisionAdapter();
    // Grade ONLY Student_1 (leave Student_13 ungraded)
    await gradeSingleScript({ batchDir, scriptId: "Student_1", adapter });
    await runCrosscheck({ batchDir, adapter });
    resolveHighFlags(batchDir);
    approveBatch({ batchDir });

    try {
      exportBatchReport({ batchDir });
      throw new Error("expected ExportBlockedError");
    } catch (err) {
      expect(err).toBeInstanceOf(ExportBlockedError);
      expect((err as ExportBlockedError).reasons).toContain("ungraded_scripts");
    }
    expect(existsSync(join(batchDir, "exports"))).toBe(false);
  });
});
