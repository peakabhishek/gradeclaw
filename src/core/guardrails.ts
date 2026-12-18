import { appendFileSync, existsSync, mkdirSync, realpathSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { BatchState, BatchUsage, GuardrailLimits } from "./types.js";

export type GuardrailErrorCode =
  | "PII_BLOCKED"
  | "INVALID_EXTENSION"
  | "CALL_CAP_EXCEEDED"
  | "COST_CAP_EXCEEDED"
  | "INVALID_LIMIT";

export class GuardrailError extends Error {
  readonly code: GuardrailErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: GuardrailErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
    this.details = details;
  }
}

export const ALLOWED_IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

// Filename/path-based blocklist (not content-based OCR redaction).
export const BLOCKED_PII_PATTERNS: readonly RegExp[] = [
  /(^|[\\/])Student_19([\\/_.-]|$)/i,
  /(^|[\\/])Student_MCQ\.csv$/i,
  /(^|[\\/])file\.txt$/i,
  /(^|[\\/]).*(name[_-]?list|student[_-]?names|roll[_-]?list|roster|contacts|pii).*/i,
  // Generic roster patterns (case-insensitive)
  /(^|[\\/])names\.csv$/i,
  /(^|[\\/])[^\\/]*_list\.csv$/i,
  /(^|[\\/])register[^\\/]*/i,
];

export const DEFAULT_MAX_MODEL_CALLS = Number(process.env.GRADECLAW_MAX_MODEL_CALLS ?? 20);
export const DEFAULT_MAX_COST_USD = Number(process.env.GRADECLAW_MAX_COST_USD ?? 0.5);

// Hard ceilings: no caller (agent, CLI arg, env var) can raise a batch above these.
export const HARD_MAX_MODEL_CALLS = 50;
export const HARD_MAX_ESTIMATED_USD = 2.0;

// Conservative per-call reservation (upper bound for one gemini-3.1-flash-lite script call).
export const RESERVED_COST_USD_PER_CALL = 0.05;

export function clampLimits(input: {
  maxModelCalls?: number;
  maxCostUsd?: number;
}): GuardrailLimits & { clamped: string[] } {
  const clamped: string[] = [];
  const rawCalls = input.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS;
  const rawCost = input.maxCostUsd ?? DEFAULT_MAX_COST_USD;
  if (!Number.isFinite(rawCalls) || rawCalls < 1) {
    throw new GuardrailError("INVALID_LIMIT", `maxModelCalls must be a finite number >= 1 (got ${rawCalls}).`);
  }
  if (!Number.isFinite(rawCost) || rawCost <= 0) {
    throw new GuardrailError("INVALID_LIMIT", `maxCostUsd must be a finite number > 0 (got ${rawCost}).`);
  }
  let maxModelCalls = Math.floor(rawCalls);
  let maxCostUsd = rawCost;
  if (maxModelCalls > HARD_MAX_MODEL_CALLS) {
    clamped.push(`maxModelCalls ${maxModelCalls} -> ${HARD_MAX_MODEL_CALLS}`);
    maxModelCalls = HARD_MAX_MODEL_CALLS;
  }
  if (maxCostUsd > HARD_MAX_ESTIMATED_USD) {
    clamped.push(`maxCostUsd ${maxCostUsd} -> ${HARD_MAX_ESTIMATED_USD}`);
    maxCostUsd = HARD_MAX_ESTIMATED_USD;
  }
  return { maxModelCalls, maxCostUsd, clamped };
}

function realPathIfExists(p: string): string | null {
  try {
    const abs = resolve(p);
    if (!existsSync(abs)) return null;
    return realpathSync(abs);
  } catch {
    return null;
  }
}

function matchBlocked(candidate: string): RegExp | null {
  for (const pattern of BLOCKED_PII_PATTERNS) {
    if (pattern.test(candidate)) return pattern;
  }
  return null;
}

/**
 * Checks the raw path string AND (when it exists) its symlink-resolved real path,
 * so a benign-looking symlink cannot point at an excluded PII file/folder.
 */
export function checkPathAllowed(targetPath: string): { allowed: boolean; reason?: string } {
  const normalized = targetPath.trim();
  if (!normalized) {
    return { allowed: true };
  }
  const rawMatch = matchBlocked(normalized);
  if (rawMatch) {
    return {
      allowed: false,
      reason: `GradeClaw PII guardrail blocked excluded path "${basename(normalized)}" (matched ${rawMatch.source}).`,
    };
  }
  const real = realPathIfExists(normalized);
  if (real) {
    const realMatch = matchBlocked(real);
    if (realMatch) {
      return {
        allowed: false,
        reason: `GradeClaw PII guardrail blocked symlink "${basename(normalized)}" -> excluded path "${basename(real)}" (matched ${realMatch.source}).`,
      };
    }
  }
  return { allowed: true };
}

export function assertPathAllowed(targetPath: string): void {
  const check = checkPathAllowed(targetPath);
  if (!check.allowed) {
    throw new GuardrailError("PII_BLOCKED", check.reason ?? "Blocked by PII guardrail", {
      targetPath,
    });
  }
}

/** Like statSync().isDirectory() but follows symlinks to their target. */
export function isDirectoryFollowingLinks(p: string): boolean {
  try {
    const real = realpathSync(p);
    return statSync(real).isDirectory();
  } catch {
    return false;
  }
}

export function assertAllowedImageFile(filePath: string): void {
  assertPathAllowed(filePath);
  const ext = extname(filePath).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    throw new GuardrailError(
      "INVALID_EXTENSION",
      `Unsupported script page extension "${ext}" for "${basename(filePath)}". Allowed: ${[...ALLOWED_IMAGE_EXTENSIONS].join(", ")}.`,
      { filePath, ext },
    );
  }
}

export interface BudgetCheck {
  allowed: boolean;
  code?: GuardrailErrorCode;
  reason?: string;
  reservedCostUsd: number;
}

/** Pre-call check: reserves `incomingCalls` calls and their estimated USD cost before the model is called. */
export function checkUsageBudget(
  usage: BatchUsage,
  limits: GuardrailLimits,
  incomingCalls = 1,
  reservedCostPerCall = RESERVED_COST_USD_PER_CALL,
): BudgetCheck {
  const reservedCostUsd = Number((incomingCalls * reservedCostPerCall).toFixed(6));
  if (usage.modelCalls + incomingCalls > limits.maxModelCalls) {
    return {
      allowed: false,
      code: "CALL_CAP_EXCEEDED",
      reservedCostUsd,
      reason: `Batch model-call cap exceeded: ${usage.modelCalls} used + ${incomingCalls} reserved > limit ${limits.maxModelCalls}.`,
    };
  }
  const projected = usage.estimatedCostUsd + reservedCostUsd;
  if (projected > limits.maxCostUsd + 1e-9) {
    return {
      allowed: false,
      code: "COST_CAP_EXCEEDED",
      reservedCostUsd,
      reason: `Batch cost cap would be exceeded: $${usage.estimatedCostUsd.toFixed(5)} spent + $${reservedCostUsd.toFixed(5)} reserved for next call = $${projected.toFixed(5)} > limit $${limits.maxCostUsd.toFixed(5)}.`,
    };
  }
  return { allowed: true, reservedCostUsd };
}

/** Checks the budget and, if allowed, records the reservation in `usage` (caller persists state before the model call). */
export function reserveUsageBudget(
  usage: BatchUsage,
  limits: GuardrailLimits,
  incomingCalls = 1,
): BudgetCheck {
  const res = checkUsageBudget(usage, limits, incomingCalls);
  if (!res.allowed) {
    throw new GuardrailError(res.code ?? "COST_CAP_EXCEEDED", res.reason ?? "Budget exceeded", {
      usage,
      limits,
      incomingCalls,
    });
  }
  usage.modelCalls += incomingCalls;
  usage.reservedCostUsd = Number(((usage.reservedCostUsd ?? 0) + res.reservedCostUsd).toFixed(6));
  return res;
}

/** Settles a reservation with the actual estimated cost after the model call returns (or fails). */
export function settleUsageReservation(
  usage: BatchUsage,
  reservedCostUsd: number,
  actualCostUsd: number,
): void {
  usage.reservedCostUsd = Number(Math.max(0, (usage.reservedCostUsd ?? 0) - reservedCostUsd).toFixed(6));
  usage.estimatedCostUsd = Number((usage.estimatedCostUsd + actualCostUsd).toFixed(6));
}

export function getAuditLogPath(batchDir: string): string {
  return join(batchDir, "audit.jsonl");
}

export type AuditSource = "core" | "plugin_hook";

/**
 * Append-only audit writer. Every entry carries `source`:
 * - "core": emitted by core functions (ingest/grade/crosscheck/review/export and core-level guardrail blocks),
 *   so Lobster CLI runs and plugin tool runs produce the same complete trail.
 * - "plugin_hook": emitted by the plugin's before_tool_call hook (pre-execution checks).
 */
export function appendAuditLog(
  auditPath: string,
  entry: Record<string, unknown>,
  source: AuditSource = "core",
): void {
  mkdirSync(dirname(auditPath), { recursive: true });
  const safeEntry: Record<string, unknown> = {
    at: new Date().toISOString(),
    source: entry.source ?? source,
    ...entry,
  };
  // Never allow accidental secret leakage in audit entries
  delete safeEntry.apiKey;
  delete safeEntry.GEMINI_API_KEY;
  appendFileSync(auditPath, JSON.stringify(safeEntry) + "\n", "utf8");
}

export function readBatchStateIfExists(batchDir: string): BatchState | null {
  const statePath = join(batchDir, "batch-state.json");
  if (!existsSync(statePath)) return null;
  return JSON.parse(readFileSync(statePath, "utf8")) as BatchState;
}
