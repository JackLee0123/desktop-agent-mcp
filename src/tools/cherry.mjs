import { z } from "zod";
import { registerTool } from "./helpers.mjs";

export function registerCherryTools(server, cherry) {
  registerTool(
    server,
    "cherry_models",
    "List all models configured in your running Cherry Studio desktop application.",
    {},
    async () => cherry.listModels()
  );

  registerTool(
    server,
    "cherry_sessions",
    "List, read, or clear persisted multi-turn Cherry Studio chat sessions.",
    {
      action: z.enum(["list", "get", "clear"]).optional().describe("Action to perform (default: list)"),
      sessionId: z.string().optional().describe("Session ID (required when action='get' or 'clear')"),
    },
    async ({ action = "list", sessionId }) => {
      if (action === "get") {
        if (!sessionId) throw new Error("sessionId is required when action='get'");
        return cherry.getSession(sessionId);
      }
      if (action === "clear") {
        if (!sessionId) throw new Error("sessionId is required when action='clear'");
        return cherry.clearSession(sessionId);
      }
      return cherry.listSessions();
    }
  );

  registerTool(
    server,
    "cherry_kb_list",
    "List Knowledge Bases in Cherry Studio (requires CHERRY_API_KEY if API Server auth is enabled).",
    {
      limit: z.number().int().positive().max(100).optional(),
      offset: z.number().int().min(0).optional(),
    },
    async (params) => cherry.listKnowledgeBases(params)
  );

  registerTool(
    server,
    "cherry_kb_search",
    "Search documents inside Cherry Studio Knowledge Bases (RAG retrieval).",
    {
      query: z.string().min(1).max(1000).describe("Search query"),
      knowledgeBaseIds: z.array(z.string()).optional().describe("Optional knowledge base IDs to restrict search"),
      documentCount: z.number().int().min(1).max(20).optional().describe("Number of chunks to return (default: 5)"),
    },
    async (params) => cherry.searchKnowledgeBases(params)
  );

  registerTool(
    server,
    "cherry_mcp_list",
    "List MCP servers configured and enabled inside Cherry Studio.",
    {},
    async () => cherry.listMcps()
  );

  registerTool(
    server,
    "cherry_mcp_call",
    "Proxy an MCP JSON-RPC request (e.g., tools/list or tools/call) to an MCP server hosted inside Cherry Studio.",
    {
      serverId: z.string().min(1).describe("Cherry Studio MCP server ID (from cherry_mcp_list)"),
      method: z.string().min(1).describe("JSON-RPC method, e.g. 'tools/list' or 'tools/call'"),
      params: z.record(z.unknown()).optional().describe("JSON-RPC params object"),
    },
    async ({ serverId, method, params }) => cherry.callMcpProxy(serverId, method, params || {})
  );
}
