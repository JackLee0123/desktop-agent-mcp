import { z } from "zod";
import { registerTool } from "./helpers.mjs";

export function registerCodexTools(server, codex) {
  registerTool(
    server,
    "codex_models",
    "List all models available in local desktop Codex via `codex app-server`.",
    {},
    async () => codex.listModels()
  );

  registerTool(
    server,
    "codex_threads",
    "List native Codex threads stored locally (shared with Codex CLI & Desktop).",
    {
      limit: z.number().int().positive().max(100).optional().describe("Max threads to return (default: 20)"),
      archived: z.boolean().optional().describe("Include archived threads (default: false)"),
      cwd: z.string().optional().describe("Optional filter by working directory"),
    },
    async (params) => codex.listThreads(params)
  );

  registerTool(
    server,
    "codex_thread_read",
    "Read details and conversation turns of a native Codex thread by threadId.",
    {
      threadId: z.string().min(1).describe("Native Codex thread ID"),
      includeTurns: z.boolean().optional().describe("Include turn history (default: true)"),
    },
    async ({ threadId, includeTurns }) => codex.readThread(threadId, includeTurns ?? true)
  );

  registerTool(
    server,
    "codex_review",
    "Run Codex's native code review (`review/start`) on a git repository.",
    {
      cwd: z.string().min(1).describe("Path to the git repository to review"),
      targetType: z
        .enum(["uncommittedChanges", "baseBranch", "commit", "custom"])
        .optional()
        .describe("Review target type (default: uncommittedChanges)"),
      branch: z.string().optional().describe("Base branch name (when targetType='baseBranch')"),
      sha: z.string().optional().describe("Commit SHA (when targetType='commit')"),
      instructions: z.string().optional().describe("Custom review instructions (when targetType='custom')"),
      model: z.string().optional().describe("Optional Codex model slug"),
      timeoutMs: z.number().int().positive().optional(),
    },
    async ({ cwd, targetType = "uncommittedChanges", branch, sha, instructions, model, timeoutMs }, extra) => {
      const targetMap = {
        baseBranch: { type: "baseBranch", branch: branch || "main" },
        commit: { type: "commit", sha: sha || "HEAD" },
        custom: { type: "custom", instructions: instructions || "Review recent changes" },
        uncommittedChanges: { type: "uncommittedChanges" },
      };
      return codex.runReview({ cwd, target: targetMap[targetType], model, timeoutMs, signal: extra?.signal });
    }
  );
}
