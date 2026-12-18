export async function readStdinJson<T = Record<string, unknown>>(): Promise<T | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw) as T;
}

export function getLobsterArgs(): Record<string, string> {
  if (process.env.LOBSTER_ARGS_JSON) {
    try {
      const parsed = JSON.parse(process.env.LOBSTER_ARGS_JSON) as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== null) out[k] = String(v);
      }
      return out;
    } catch {
      // fall through to individual env vars
    }
  }
  return {
    batchDir: process.env.LOBSTER_ARG_BATCHDIR ?? process.env.LOBSTER_ARG_BATCH_DIR ?? "",
    scriptsDir: process.env.LOBSTER_ARG_SCRIPTSDIR ?? process.env.LOBSTER_ARG_SCRIPTS_DIR ?? "",
    rubricPath: process.env.LOBSTER_ARG_RUBRICPATH ?? process.env.LOBSTER_ARG_RUBRIC_PATH ?? "",
    workspaceDir: process.env.LOBSTER_ARG_WORKSPACEDIR ?? process.env.LOBSTER_ARG_WORKSPACE_DIR ?? "",
    scriptFilter: process.env.LOBSTER_ARG_SCRIPTFILTER ?? process.env.LOBSTER_ARG_SCRIPT_FILTER ?? "",
    provider: process.env.LOBSTER_ARG_PROVIDER ?? "gemini",
  };
}
