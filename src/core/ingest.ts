import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  ALLOWED_IMAGE_EXTENSIONS,
  appendAuditLog,
  assertAllowedImageFile,
  assertPathAllowed,
  clampLimits,
  getAuditLogPath,
  GuardrailError,
} from "./guardrails.js";
import type { BatchManifest, BatchState, Rubric, ScriptEntry } from "./types.js";

export interface IngestInput {
  batchDir: string;
  scriptsDir: string;
  rubricPath: string;
  workspaceDir: string;
  batchId?: string;
  scriptFilter?: string[];
  maxModelCalls?: number;
  maxCostUsd?: number;
}

export function loadRubric(rubricPath: string): Rubric {
  assertPathAllowed(rubricPath);
  if (!existsSync(rubricPath)) {
    throw new Error(`Rubric file not found: ${rubricPath}`);
  }
  const raw = JSON.parse(readFileSync(rubricPath, "utf8")) as Rubric;
  if (!raw.examId || !Array.isArray(raw.questions) || raw.questions.length === 0) {
    throw new Error(`Invalid rubric schema in ${rubricPath}: expected examId and non-empty questions[].`);
  }
  return raw;
}

function naturalSort(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function collectScriptPages(dirPath: string): string[] {
  const entries = readdirSync(dirPath).sort(naturalSort);
  const pages: string[] = [];
  for (const name of entries) {
    const full = join(dirPath, name);
    assertPathAllowed(full);
    if (!statSync(full).isFile()) continue;
    assertAllowedImageFile(full);
    pages.push(full);
  }
  return pages;
}

export function ingestBatch(input: IngestInput): {
  manifest: BatchManifest;
  rubric: Rubric;
  manifestPath: string;
  statePath: string;
} {
  try {
    return ingestBatchInner(input);
  } catch (err) {
    if (err instanceof GuardrailError) {
      appendAuditLog(getAuditLogPath(resolve(input.batchDir)), {
        event: "guardrail_blocked",
        stage: "exam_ingest",
        guardrail: err.code,
        reason: err.message,
      });
    }
    throw err;
  }
}

function ingestBatchInner(input: IngestInput): {
  manifest: BatchManifest;
  rubric: Rubric;
  manifestPath: string;
  statePath: string;
} {
  const batchDir = resolve(input.batchDir);
  const scriptsDir = resolve(input.scriptsDir);
  const rubricPath = resolve(input.rubricPath);
  const workspaceDir = resolve(input.workspaceDir);
  const auditPath = getAuditLogPath(batchDir);

  assertPathAllowed(batchDir);
  assertPathAllowed(scriptsDir);
  assertPathAllowed(rubricPath);
  assertPathAllowed(workspaceDir);

  const rubric = loadRubric(rubricPath);
  if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) {
    throw new Error(`Scripts directory not found: ${scriptsDir}`);
  }

  const filterSet =
    input.scriptFilter && input.scriptFilter.length > 0
      ? new Set(input.scriptFilter.map((s) => s.trim()).filter(Boolean))
      : null;

  for (const f of filterSet ?? []) assertPathAllowed(f);

  const scripts: ScriptEntry[] = [];
  const rootEntries = readdirSync(scriptsDir).sort(naturalSort);

  // Case 1: scriptsDir contains image files directly (single-script folder)
  const directImages = rootEntries.filter((name) => {
    const full = join(scriptsDir, name);
    if (!statSync(full).isFile()) return false;
    const dot = name.lastIndexOf(".");
    return dot >= 0 && ALLOWED_IMAGE_EXTENSIONS.has(name.slice(dot).toLowerCase());
  });

  if (directImages.length > 0) {
    const scriptId = basename(scriptsDir);
    assertPathAllowed(scriptId);
    if (!filterSet || filterSet.has(scriptId)) {
      scripts.push({
        scriptId,
        dir: scriptsDir,
        pages: collectScriptPages(scriptsDir),
      });
    }
  } else {
    // Case 2: scriptsDir contains one subdirectory per student script
    for (const entry of rootEntries) {
      const full = join(scriptsDir, entry);
      const st = statSync(full);
      if (st.isFile()) {
        // Check non-script files in root against PII blocklist (e.g. Student_MCQ.csv, file.txt)
        assertPathAllowed(full);
        continue;
      }
      if (!st.isDirectory()) continue;
      if (filterSet && !filterSet.has(entry)) continue;
      assertPathAllowed(full);
      const pages = collectScriptPages(full);
      if (pages.length > 0) {
        scripts.push({ scriptId: entry, dir: full, pages });
      }
    }
  }

  if (scripts.length === 0) {
    throw new Error(
      `No valid script folders with page images found in ${scriptsDir}${filterSet ? ` matching filter [${[...filterSet].join(", ")}]` : ""}.`,
    );
  }

  mkdirSync(batchDir, { recursive: true });
  mkdirSync(join(batchDir, "grades"), { recursive: true });

  const limits = clampLimits({ maxModelCalls: input.maxModelCalls, maxCostUsd: input.maxCostUsd });
  const batchId = input.batchId ?? basename(batchDir);
  const manifest: BatchManifest = {
    batchId,
    createdAt: new Date().toISOString(),
    workspaceDir,
    batchDir,
    rubricPath,
    scriptsRoot: scriptsDir,
    scripts,
    guardrails: {
      maxModelCalls: limits.maxModelCalls,
      maxCostUsd: limits.maxCostUsd,
    },
  };

  const state: BatchState = {
    manifest,
    usage: { modelCalls: 0, estimatedCostUsd: 0, reservedCostUsd: 0 },
    grades: {},
    crosscheckDone: false,
    teacherApproved: false,
  };

  const manifestPath = join(batchDir, "batch-manifest.json");
  const statePath = join(batchDir, "batch-state.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", "utf8");

  appendAuditLog(auditPath, {
    event: "exam_ingest",
    batchId,
    scriptsCount: scripts.length,
    scriptIds: scripts.map((s) => s.scriptId),
    totalPages: scripts.reduce((sum, s) => sum + s.pages.length, 0),
    rubricId: rubric.examId,
    guardrails: manifest.guardrails,
    limitsClamped: limits.clamped,
  });

  return { manifest, rubric, manifestPath, statePath };
}
