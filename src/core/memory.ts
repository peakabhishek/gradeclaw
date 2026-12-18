import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CalibrationRule } from "./types.js";

export const MAX_CALIBRATION_RULE_CHARS = 300;
export const MAX_CALIBRATION_RULES = 20;

const SECTION_HEADER = "## GradeClaw Rubric Calibrations";
const RULE_LINE_RE =
  /^-\s+\[(CAL-\d+)\]\s+\(scope:\s*([^|]+?)\s*\|\s*batch:\s*([^|]+?)\s*\|\s*([0-9-]+)\):\s*(.+)$/;

export function getMemoryFilePath(workspaceDir: string): string {
  return join(workspaceDir, "MEMORY.md");
}

export function getDailyMemoryPath(workspaceDir: string, dateStr?: string): string {
  const day = dateStr ?? new Date().toISOString().slice(0, 10);
  return join(workspaceDir, "memory", `${day}-grading.md`);
}

export function loadCalibrationRules(workspaceDir: string): CalibrationRule[] {
  const memoryPath = getMemoryFilePath(workspaceDir);
  if (!existsSync(memoryPath)) {
    return [];
  }
  const content = readFileSync(memoryPath, "utf8");
  const lines = content.split(/\r?\n/);
  const rules: CalibrationRule[] = [];
  const seen = new Set<string>();
  let inSection = false;

  for (const line of lines) {
    if (line.trim() === SECTION_HEADER) {
      inSection = true;
      continue;
    }
    if (inSection && line.startsWith("## ")) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    const match = RULE_LINE_RE.exec(line.trim());
    if (!match) continue;
    const [, id, scopeRaw, batchRaw, recordedAt, ruleText] = match;
    const normalized = ruleText.trim();
    if (seen.has(normalized.toLowerCase())) continue;
    seen.add(normalized.toLowerCase());
    rules.push({
      id: id.trim(),
      rule: normalized,
      questionScope: scopeRaw.trim() === "ALL" ? undefined : scopeRaw.trim(),
      sourceBatch: batchRaw.trim() === "unknown" ? undefined : batchRaw.trim(),
      recordedAt: recordedAt.trim(),
    });
  }

  return rules;
}

/** All CAL ids present in the calibration section, including duplicate rule lines. */
function listStoredRuleIds(workspaceDir: string): number[] {
  const memoryPath = getMemoryFilePath(workspaceDir);
  if (!existsSync(memoryPath)) return [];
  const nums: number[] = [];
  let inSection = false;
  for (const line of readFileSync(memoryPath, "utf8").split(/\r?\n/)) {
    if (line.trim() === SECTION_HEADER) { inSection = true; continue; }
    if (inSection && line.startsWith("## ")) { inSection = false; continue; }
    if (!inSection) continue;
    const m = RULE_LINE_RE.exec(line.trim());
    if (m) nums.push(Number(m[1].slice(4)));
  }
  return nums;
}

export class CalibrationRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CalibrationRuleError";
  }
}

export function saveCalibrationRule(
  workspaceDir: string,
  input: {
    rule: string;
    questionScope?: string;
    sourceBatch?: string;
    date?: string;
  },
): {
  rule: CalibrationRule;
  memoryPath: string;
  dailyLogPath: string;
  /** True when an identical rule already existed and nothing new was written. */
  deduplicated: boolean;
} {
  const cleanedRule = input.rule.trim().replace(/\s+/g, " ");
  if (!cleanedRule) {
    throw new CalibrationRuleError("Calibration rule text cannot be empty.");
  }
  if (cleanedRule.length > MAX_CALIBRATION_RULE_CHARS) {
    throw new CalibrationRuleError(
      `Calibration rule is ${cleanedRule.length} characters; the maximum is ${MAX_CALIBRATION_RULE_CHARS}.`,
    );
  }

  mkdirSync(workspaceDir, { recursive: true });
  const memoryPath = getMemoryFilePath(workspaceDir);
  const day = input.date ?? new Date().toISOString().slice(0, 10);
  const dailyLogPath = getDailyMemoryPath(workspaceDir, day);
  mkdirSync(join(workspaceDir, "memory"), { recursive: true });

  const existing = loadCalibrationRules(workspaceDir);
  const duplicate = existing.find((r) => r.rule.toLowerCase() === cleanedRule.toLowerCase());
  if (duplicate) {
    return { rule: duplicate, memoryPath, dailyLogPath, deduplicated: true };
  }
  if (existing.length >= MAX_CALIBRATION_RULES) {
    throw new CalibrationRuleError(
      `Workspace already stores ${existing.length} calibration rules; the maximum is ${MAX_CALIBRATION_RULES}.`,
    );
  }
  const storedIds = listStoredRuleIds(workspaceDir);
  const nextNum = (storedIds.length > 0 ? Math.max(...storedIds) : 0) + 1;
  const id = `CAL-${String(nextNum).padStart(3, "0")}`;
  const scopeLabel = input.questionScope?.trim() || "ALL";
  const batchLabel = input.sourceBatch?.trim() || "unknown";

  const created: CalibrationRule = {
    id,
    rule: cleanedRule,
    questionScope: scopeLabel === "ALL" ? undefined : scopeLabel,
    sourceBatch: batchLabel === "unknown" ? undefined : batchLabel,
    recordedAt: day,
  };

  const bullet = `- [${id}] (scope: ${scopeLabel} | batch: ${batchLabel} | ${day}): ${cleanedRule}`;

  if (!existsSync(memoryPath)) {
    const initial = [
      "# Workspace Memory",
      "",
      SECTION_HEADER,
      "",
      "Teacher-approved rubric calibration rules applied automatically to future GradeClaw batches:",
      "",
      bullet,
      "",
    ].join("\n");
    writeFileSync(memoryPath, initial, "utf8");
  } else {
    const current = readFileSync(memoryPath, "utf8");
    if (current.includes(SECTION_HEADER)) {
      const idx = current.indexOf(SECTION_HEADER);
      const afterHeader = current.slice(idx + SECTION_HEADER.length);
      const nextSectionMatch = /\n## /.exec(afterHeader);
      if (nextSectionMatch) {
        const insertAt = idx + SECTION_HEADER.length + nextSectionMatch.index;
        const updated =
          current.slice(0, insertAt).trimEnd() + "\n" + bullet + "\n" + current.slice(insertAt);
        writeFileSync(memoryPath, updated, "utf8");
      } else {
        const updated = current.trimEnd() + "\n" + bullet + "\n";
        writeFileSync(memoryPath, updated, "utf8");
      }
    } else {
      const updated =
        current.trimEnd() +
        "\n\n" +
        SECTION_HEADER +
        "\n\n" +
        "Teacher-approved rubric calibration rules applied automatically to future GradeClaw batches:\n\n" +
        bullet +
        "\n";
      writeFileSync(memoryPath, updated, "utf8");
    }
  }

  if (!existsSync(dailyLogPath)) {
    writeFileSync(
      dailyLogPath,
      `# Grading Calibration Log (${day})\n\n`,
      "utf8",
    );
  }
  appendFileSync(
    dailyLogPath,
    `- ${new Date().toISOString()} ${bullet.slice(2)}\n`,
    "utf8",
  );

  return { rule: created, memoryPath, dailyLogPath, deduplicated: false };
}

export function formatCalibrationRulesForPrompt(rules: CalibrationRule[]): string {
  if (rules.length === 0) {
    return "No teacher rubric calibration rules are active yet.";
  }
  return [
    "ACTIVE TEACHER RUBRIC CALIBRATION RULES (from workspace MEMORY.md — you MUST follow these and list any applied rule IDs in appliedCalibrationRules):",
    ...rules.map(
      (r) => `- [${r.id}] (scope: ${r.questionScope ?? "ALL"}): ${r.rule}`,
    ),
  ].join("\n");
}
