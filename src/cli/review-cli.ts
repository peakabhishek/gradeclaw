import { applyTeacherDecision, approveBatch, getReviewQueue } from "../core/index.js";

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const batchDir = args.batchDir ?? args["batch-dir"];
if (!batchDir) {
  console.error("Usage: node dist/cli/review-cli.js --batch-dir <dir> [--list | --approve-batch [--note <text>] | --flag-id <id> --action approve|adjust_marks|add_note [--mark <n>] [--note <text>] [--calibration-rule <rule>] [--scope <Q#|ALL>]]");
  process.exit(1);
}

if (args["approve-batch"] === "true" || args.action === "approve_batch") {
  console.log(JSON.stringify(approveBatch({ batchDir, note: args.note, via: "review_cli" }), null, 2));
  process.exit(0);
}

if (args.list === "true" || !args["flag-id"]) {
  console.log(JSON.stringify(getReviewQueue(batchDir), null, 2));
  process.exit(0);
}

const action = args.action as "approve" | "adjust_marks" | "add_note";
const result = applyTeacherDecision({
  batchDir,
  flagId: args["flag-id"],
  action,
  finalMark: args.mark !== undefined ? Number(args.mark) : undefined,
  note: args.note,
  calibrationRule: args["calibration-rule"],
  calibrationScope: args.scope,
  date: args.date,
});

console.log(JSON.stringify(result, null, 2));
