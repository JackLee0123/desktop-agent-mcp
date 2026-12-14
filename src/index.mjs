#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveConfig } from "./core/discovery.mjs";
import { createProviderRegistry } from "./core/provider.mjs";
import { CodexAdapter } from "./adapters/codex.mjs";
import { CherryStudioAdapter } from "./adapters/cherry.mjs";
import { DeepSeekHarnessAdapter } from "./adapters/deepseek.mjs";
import { ChatGPTDesktopAdapter } from "./adapters/chatgpt.mjs";
import { TaskOrchestrator } from "./orchestrator.mjs";
import { createDesktopAgentMcpServer } from "./server.mjs";

const config = resolveConfig();
const registry = createProviderRegistry([
  new CodexAdapter(config),
  new CherryStudioAdapter(config),
  new DeepSeekHarnessAdapter(config),
  new ChatGPTDesktopAdapter(config),
]);
const orchestrator = new TaskOrchestrator(registry);
const server = createDesktopAgentMcpServer({ registry, orchestrator });

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    registry.closeAll();
  } finally {
    // Give taskkill / SIGTERM a moment to be dispatched before exiting.
    setTimeout(() => process.exit(0), 300).unref();
  }
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// When the MCP client disconnects (stdin closed), stop child processes instead of lingering as an orphan.
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
// Last line of defense: log instead of crashing the whole MCP server on a stray async error.
process.on("unhandledRejection", (reason) => {
  console.error("[desktop-agent-mcp] Unhandled rejection:", reason);
});

const transport = new StdioServerTransport();
transport.onclose = shutdown;
await server.connect(transport);
