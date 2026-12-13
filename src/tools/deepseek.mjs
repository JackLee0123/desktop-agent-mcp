import { z } from "zod";
import { registerTool } from "./helpers.mjs";

export function registerDeepSeekTools(server, deepseek) {
  registerTool(
    server,
    "dsh_models",
    "List all configured providers and models in DeepSeek Harness profiles (~/.dsh/profiles/*/cordis.patch.yml).",
    {},
    async () => deepseek.listModels()
  );

  registerTool(
    server,
    "dsh_workspaces",
    "List DeepSeek Harness Desktop workspaces and persisted session IDs from ~/.dsh/storages/workspace.json.",
    {},
    async () => deepseek.listWorkspaces()
  );

  registerTool(
    server,
    "dsh_session_mcp",
    "Call DeepSeek Harness Desktop's built-in `dsh-session-mcp` HTTP MCP server (requires DeepSeek Harness GUI to be running).",
    {
      method: z.string().min(1).describe("MCP JSON-RPC method, e.g. 'tools/list' or 'tools/call'"),
      params: z.record(z.unknown()).optional().describe("Params for the RPC method"),
    },
    async ({ method, params }) => deepseek.callSessionMcp(method, params || {})
  );
}
