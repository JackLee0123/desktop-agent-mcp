import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerOrchestratorTools } from "./tools/orchestrator.mjs";
import { registerCodexTools } from "./tools/codex.mjs";
import { registerCherryTools } from "./tools/cherry.mjs";
import { registerDeepSeekTools } from "./tools/deepseek.mjs";
import { registerChatGptTools } from "./tools/chatgpt.mjs";

const { version: PACKAGE_VERSION } = createRequire(import.meta.url)("../package.json");

/**
 * Construct a configured `McpServer` bound to the given provider registry and task orchestrator.
 * Separated from stdio transport bootstrap so it can be unit-tested cleanly with mock adapters.
 */
export function createDesktopAgentMcpServer({ registry, orchestrator }) {
  const server = new McpServer({
    name: "desktop-agent-mcp",
    version: PACKAGE_VERSION,
  });

  registerOrchestratorTools(server, { registry, orchestrator });
  registerCodexTools(server, registry.get("codex"));
  registerCherryTools(server, registry.get("cherry_studio"));
  registerDeepSeekTools(server, registry.get("deepseek_harness"));
  registerChatGptTools(server, registry.get("chatgpt"));

  return server;
}
