import { z } from "zod";
import { PROVIDER_IDS } from "../core/provider.mjs";
import { registerTool } from "./helpers.mjs";

const ProviderEnum = z.enum(PROVIDER_IDS);

export function registerOrchestratorTools(server, { registry, orchestrator }) {
  registerTool(
    server,
    "desktop_agents_status",
    "Check health, capabilities, default models, and local endpoints of desktop Codex, Cherry Studio, DeepSeek Harness, and ChatGPT Desktop.",
    {},
    async () => {
      const entries = await Promise.all(
        registry.all().map(async (adapter) => [adapter.id, await adapter.status()])
      );
      return Object.fromEntries(entries);
    }
  );

  registerTool(
    server,
    "desktop_agent_launch",
    "Launch the desktop GUI application for Codex, Cherry Studio, DeepSeek Harness, or ChatGPT Desktop (with CDP enabled).",
    {
      target: ProviderEnum.describe("Which desktop application to launch"),
    },
    async ({ target }) => registry.get(target).launch()
  );

  registerTool(
    server,
    "list_models",
    "List available models across one or all desktop agents (Codex, Cherry Studio, DeepSeek Harness, ChatGPT Desktop).",
    {
      provider: ProviderEnum.optional().describe(
        "Filter by a single provider, or omit to query all four desktop agents"
      ),
    },
    async ({ provider }) => {
      if (provider) {
        return { provider, models: await registry.get(provider).listModels() };
      }
      const entries = await Promise.all(
        registry.all().map(async (adapter) => {
          try {
            return [adapter.id, { ok: true, models: await adapter.listModels() }];
          } catch (err) {
            return [adapter.id, { ok: false, error: err.message }];
          }
        })
      );
      return Object.fromEntries(entries);
    }
  );

  registerTool(
    server,
    "set_default_model",
    "Switch and persist the default model for Codex (~/.codex/config.toml), DeepSeek Harness (cordis.patch.yml), Cherry Studio (MCP preference), or ChatGPT Desktop (UI picker + MCP preference).",
    {
      provider: ProviderEnum.describe("Target desktop agent whose default model should be changed"),
      model: z.string().min(1).describe("Model ID (or short name for Cherry Studio / ChatGPT Desktop; `provider::modelId` supported for DeepSeek Harness)"),
      effort: z
        .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Optional default reasoning effort (Codex only)"),
      modelProvider: z
        .string()
        .optional()
        .describe("Optional upstream provider key in DeepSeek Harness (e.g., `magpie`, `magpie-responses`)"),
      profiles: z
        .array(z.enum(["headless", "desktop"]))
        .optional()
        .describe("DeepSeek Harness profiles to update (default: ['headless', 'desktop'])"),
    },
    async ({ provider, model, effort, modelProvider, profiles }) =>
      registry.get(provider).setDefaultModel(model, { effort, modelProvider, profiles })
  );

  registerTool(
    server,
    "delegate_task",
    "Delegate a prompt or coding task to desktop Codex, Cherry Studio, DeepSeek Harness, or ChatGPT Desktop. Supports sync (wait=true) or async background (wait=false) execution, per-task model switching, and session continuation via sessionId.",
    {
      provider: ProviderEnum.describe("Target desktop agent provider"),
      prompt: z.string().min(1).describe("Instruction or question to send to the target agent"),
      cwd: z
        .string()
        .optional()
        .describe("Working directory for coding agents (Codex / DeepSeek Harness)"),
      sessionId: z
        .string()
        .optional()
        .describe("Optional native threadId (Codex), conversationId (ChatGPT Desktop), or sessionId (Cherry Studio / DeepSeek Harness) to continue a conversation"),
      model: z
        .string()
        .optional()
        .describe("Optional model override (Codex slug, Cherry Studio full/short name, DeepSeek Harness model/`provider::model`, or ChatGPT Desktop model name/slug)"),
      modelProvider: z
        .string()
        .optional()
        .describe("Optional DeepSeek Harness upstream provider name (e.g., `magpie`)"),
      systemPrompt: z.string().optional().describe("Optional system prompt (Cherry Studio)"),
      sandbox: z
        .enum(["read-only", "workspace-write", "danger-full-access"])
        .optional()
        .describe("Codex sandbox mode (default: workspace-write)"),
      approvalPolicy: z
        .enum(["never", "on-request"])
        .optional()
        .describe("Codex approval policy (default: never)"),
      effort: z
        .enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
        .optional()
        .describe("Codex reasoning effort level"),
      temperature: z.number().optional().describe("Sampling temperature (Cherry Studio)"),
      maxTokens: z.number().int().positive().optional().describe("Max output tokens (Cherry Studio)"),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Execution timeout in milliseconds (default: 180000)"),
      wait: z
        .boolean()
        .optional()
        .describe("If true (default), wait for completion. If false, return taskId immediately for async orchestration."),
    },
    async (params) => orchestrator.delegateTask(params)
  );

  registerTool(
    server,
    "task_status",
    "Get the current status, sessionId, and output of a delegated task by taskId.",
    {
      taskId: z.string().min(1).describe("Task ID returned by delegate_task"),
    },
    async ({ taskId }) => orchestrator.getTaskStatus(taskId)
  );

  registerTool(
    server,
    "task_wait",
    "Wait for an asynchronous delegated task to finish and return its result.",
    {
      taskId: z.string().min(1).describe("Task ID returned by delegate_task"),
      timeoutMs: z.number().int().positive().optional().describe("Max milliseconds to wait (default: 120000)"),
    },
    async ({ taskId, timeoutMs }) => orchestrator.waitForTask(taskId, timeoutMs)
  );

  registerTool(
    server,
    "task_cancel",
    "Cancel a running delegated task across any desktop provider.",
    {
      taskId: z.string().min(1).describe("Task ID to cancel"),
    },
    async ({ taskId }) => orchestrator.cancelTask(taskId)
  );

  registerTool(
    server,
    "task_list",
    "List recent delegated tasks managed by this MCP server.",
    {
      provider: ProviderEnum.optional(),
      status: z.enum(["running", "completed", "failed", "cancelled", "timeout"]).optional(),
      limit: z.number().int().positive().max(100).optional(),
    },
    async (params) => orchestrator.listTasks(params)
  );
}
