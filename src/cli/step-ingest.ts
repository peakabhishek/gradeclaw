import { ingestBatch } from "../core/index.js";
import { getLobsterArgs } from "./common.js";

const args = getLobsterArgs();
const batchDir = args.batchDir || "./runs/batch-1";
const scriptsDir = args.scriptsDir || "./samples/anna-university-cc-by-4";
const rubricPath = args.rubricPath || "./samples/anna-university-cc-by-4/rubric.json";
const workspaceDir = args.workspaceDir || "./runs/workspace";
const scriptFilter = args.scriptFilter
  ? args.scriptFilter
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  : undefined;

const out = ingestBatch({
  batchDir,
  scriptsDir,
  rubricPath,
  workspaceDir,
  scriptFilter,
});

console.log(
  JSON.stringify({
    batchId: out.manifest.batchId,
    batchDir: out.manifest.batchDir,
    workspaceDir: out.manifest.workspaceDir,
    scripts: out.manifest.scripts.map((s) => s.scriptId),
    totalPages: out.manifest.scripts.reduce((sum, s) => sum + s.pages.length, 0),
    rubricQuestions: out.rubric.questions.length,
    totalMarks: out.rubric.totalMarks,
  }),
);
