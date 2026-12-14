import { z } from "zod";
import { PROVIDER_IDS } from "../core/provider.mjs";
import { registerTool, createProgressReporter } from "./helpers.mjs";

const ProviderEnum = z.enum(PROVIDER_IDS);

const EffortEnum = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

/** Options shared by `delegate_task` and `delegate_broadcast`. */
const sharedTaskOptions = {
  prompt: z.string().min(1).describe("Instruction or question to send to the target agent"),
  cwd: z
    .string()
    .optional()
    .describe("Working directory for coding agents (Codex / DeepSeek Harness)"),
  systemPrompt: z.string().optional().describe("Optional system prompt (Cherry Studio)"),
  sandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .optional()
    .describe("Codex sandbox mode (default: workspace-write)"),
  approvalPolicy: z
    .enum(["never", "on-request"])
    .optional()
    .describe("Codex approval policy (default: never)"),
  effort: EffortEnum.optional().describe("Codex reasoning effort level"),
  temperature: z.number().optional().describe("Sampling temperature (Cherry Studio)"),
  maxTokens: z.number().int().positive().optional().describe("Max output tokens (Cherry Studio)"),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Execution timeout in milliseconds (default: 180000)"),
};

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
      effort: EffortEnum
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
    "Delegate a prompt or coding task to desktop Codex, Cherry Studio, DeepSeek Harness, or ChatGPT Desktop. Supports sync (wait=true) or async background (wait=false) execution, per-task model switching, and session continuation via sessionId. Sync calls emit MCP progress notifications and are cancelled if the client cancels the request.",
    {
      provider: ProviderEnum.describe("Target desktop agent provider"),
      ...sharedTaskOptions,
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
      wait: z
        .boolean()
        .optional()
        .describe("If true (default), wait for completion. If false, return taskId immediately for async orchestration."),
    },
    async (params, extra) =>
      orchestrator.delegateTask(params, {
        signal: extra?.signal,
        onProgress: createProgressReporter(extra),
      })
  );

  registerTool(
    server,
    "delegate_broadcast",
    "Send the same prompt to several desktop agents in parallel (e.g. to compare answers or get multiple code reviews). Per-provider models can be set via `models`. Returns all results (wait=true) or the list of taskIds (wait=false).",
    {
      providers: z
        .array(ProviderEnum)
        .min(1)
        .describe("Desktop agents to fan out to, e.g. ['codex', 'chatgpt', 'cherry_studio']"),
      ...sharedTaskOptions,
      models: z
        .record(z.string())
        .optional()
        .describe("Optional per-provider model override map, e.g. { \"codex\": \"gpt-5-codex\", \"cherry_studio\": \"qwen-max\" }"),
      wait: z
        .boolean()
        .optional()
        .describe("If true (default), wait for all providers. If false, return taskIds immediately (use task_wait with taskIds)."),
    },
    async (params, extra) =>
      orchestrator.broadcastTask(params, {
        signal: extra?.signal,
        onProgress: createProgressReporter(extra),
      })
  );

  registerTool(
    server,
    "task_status",
    "Get the current status, sessionId, output (or live partialOutput while running) of a delegated task by taskId.",
    {
      taskId: z.string().min(1).describe("Task ID returned by delegate_task"),
    },
    async ({ taskId }) => orchestrator.getTaskStatus(taskId)
  );

  registerTool(
    server,
    "task_wait",
    "Wait for one (taskId) or several (taskIds) asynchronous delegated tasks to finish and return their results. With taskIds, mode='all' (default) waits for every task, mode='any' returns as soon as one finishes.",
    {
      taskId: z.string().min(1).optional().describe("Single task ID returned by delegate_task"),
      taskIds: z.array(z.string().min(1)).min(1).optional().describe("Multiple task IDs (e.g. from delegate_broadcast with wait=false)"),
      mode: z.enum(["all", "any"]).optional().describe("For taskIds: wait for all (default) or any"),
      timeoutMs: z.number().int().positive().optional().describe("Max milliseconds to wait (default: 120000)"),
    },
    async ({ taskId, taskIds, mode, timeoutMs }) => {
      if (taskIds?.length) return orchestrator.waitForTasks(taskIds, { mode, timeoutMs });
      if (!taskId) throw new Error("Provide either `taskId` or `taskIds`.");
      return orchestrator.waitForTask(taskId, timeoutMs);
    }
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

  registerTool(
    server,
    "task_clear",
    "Remove finished (non-running) tasks from the in-memory task history.",
    {
      olderThanMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Only remove tasks that finished more than this many milliseconds ago (default: all finished tasks)"),
    },
    async (params) => orchestrator.clearTasks(params)
  );
}
