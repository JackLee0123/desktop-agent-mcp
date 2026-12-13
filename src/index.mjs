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

function shutdown() {
  registry.closeAll();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const transport = new StdioServerTransport();
await server.connect(transport);
