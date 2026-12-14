import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createProviderRegistry } from "../../src/core/provider.mjs";
import { TaskOrchestrator } from "../../src/orchestrator.mjs";
import { createDesktopAgentMcpServer } from "../../src/server.mjs";

function createMockRegistry() {
  const mkBase = (id, model) => ({
    id,
    async status() {
      return { available: true, defaultModel: model };
    },
    async listModels() {
      return [{ id: model, isDefault: true }];
    },
    async setDefaultModel(nextModel) {
      return { provider: id, defaultModel: nextModel };
    },
    async runTask({ prompt, model }) {
      return { status: "completed", sessionId: `${id}-sess`, model, output: `${id}:${prompt}` };
    },
    launch() {
      return { provider: id, launched: true };
    },
    close() {},
  });

  return createProviderRegistry([
    {
      ...mkBase("codex", "gpt-5-codex"),
      async listThreads() {
        return [{ id: "t-1", name: "demo" }];
      },
      async readThread(threadId) {
        return { thread: { id: threadId } };
      },
      async runReview() {
        return { status: "completed", output: "LGTM" };
      },
    },
    {
      ...mkBase("cherry_studio", "provider:model-a"),
      listSessions() {
        return [];
      },
      clearSession(sessionId) {
        return { cleared: true, sessionId };
      },
      async listKnowledgeBases() {
        return { knowledge_bases: [], total: 0 };
      },
      async searchKnowledgeBases() {
        return { results: [], total: 0 };
      },
      async listMcps() {
        return { servers: [] };
      },
      async callMcpProxy() {
        return { ok: true };
      },
    },
    {
      ...mkBase("deepseek_harness", "magpie::model-x"),
      listWorkspaces() {
        return { defaultWorkspaceId: null, workspaces: [] };
      },
      async callSessionMcp() {
        return { tools: [] };
      },
    },
    {
      ...mkBase("chatgpt", "GPT-6.2"),
      async listConversations() {
        return { total: 1, items: [{ id: "conv-1", title: "Demo" }] };
      },
      async readConversation(conversationId) {
        return { id: conversationId, messages: [] };
      },
      async openConversation(conversationId) {
        return { provider: "chatgpt", opened: conversationId ? "conversation" : "new_chat", conversationId: conversationId || null };
      },
      async switchMode(mode) {
        return { provider: "chatgpt", mode, switched: true };
      },
    },
  ]);
}

test("McpServer exposes all 29 tools and handles unified orchestration calls over MCP protocol", async () => {
  const registry = createMockRegistry();
  const orchestrator = new TaskOrchestrator(registry);
  const server = createDesktopAgentMcpServer({ registry, orchestrator });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "unit-test-client", version: "1.0.0" });

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 29);
    const names = new Set(tools.map((t) => t.name));
    assert.ok(names.has("delegate_broadcast"));
    assert.ok(names.has("task_clear"));
    assert.ok(names.has("desktop_agents_status"));
    assert.ok(names.has("list_models"));
    assert.ok(names.has("set_default_model"));
    assert.ok(names.has("delegate_task"));
    assert.ok(names.has("dsh_models"));
    assert.ok(names.has("chatgpt_models"));
    assert.ok(names.has("chatgpt_conversations"));
    assert.ok(names.has("chatgpt_conversation_read"));
    assert.ok(names.has("chatgpt_open_conversation"));
    assert.ok(names.has("chatgpt_switch_mode"));

    const callJson = async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(res.isError), false, `Tool ${name} errored: ${JSON.stringify(res)}`);
      return JSON.parse(res.content[0].text);
    };

    const status = await callJson("desktop_agents_status");
    assert.equal(status.codex.available, true);
    assert.equal(status.cherry_studio.available, true);
    assert.equal(status.deepseek_harness.available, true);
    assert.equal(status.chatgpt.available, true);

    const allModels = await callJson("list_models");
    assert.equal(allModels.codex.ok, true);
    assert.equal(allModels.cherry_studio.ok, true);
    assert.equal(allModels.deepseek_harness.ok, true);
    assert.equal(allModels.chatgpt.ok, true);

    const chatgptDelegated = await callJson("delegate_task", {
      provider: "chatgpt",
      prompt: "hello chatgpt",
    });
    assert.equal(chatgptDelegated.status, "completed");
    assert.equal(chatgptDelegated.output, "chatgpt:hello chatgpt");

    const switched = await callJson("set_default_model", {
      provider: "deepseek_harness",
      model: "magpie::new-model",
    });
    assert.equal(switched.defaultModel, "magpie::new-model");

    const delegated = await callJson("delegate_task", {
      provider: "codex",
      prompt: "hello world",
    });
    assert.equal(delegated.status, "completed");
    assert.equal(delegated.output, "codex:hello world");

    const broadcast = await callJson("delegate_broadcast", {
      providers: ["codex", "cherry_studio"],
      prompt: "compare",
      models: { codex: "gpt-x" },
    });
    assert.equal(broadcast.mode, "sync");
    assert.deepEqual(broadcast.summary, { codex: "completed", cherry_studio: "completed" });
    assert.equal(broadcast.results.find((r) => r.provider === "codex").model, "gpt-x");

    const asyncBroadcast = await callJson("delegate_broadcast", {
      providers: ["deepseek_harness", "chatgpt"],
      prompt: "later",
      wait: false,
    });
    const waited = await callJson("task_wait", {
      taskIds: asyncBroadcast.tasks.map((t) => t.taskId),
      mode: "all",
    });
    assert.equal(waited.waitTimedOut, false);
    assert.equal(waited.finished.length, 2);

    const cleared = await callJson("task_clear");
    assert.ok(cleared.removed >= 4);
    assert.equal(cleared.remaining, 0);
  } finally {
    await client.close();
    await server.close();
  }
});
