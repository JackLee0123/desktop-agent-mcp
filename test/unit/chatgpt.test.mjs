import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChatGPTDesktopAdapter,
  extractConversationMessages,
  matchChatGptModel,
  normalizeModelKey,
} from "../../src/adapters/chatgpt.mjs";

test("normalizeModelKey and matchChatGptModel match ChatGPT slugs and UI labels", () => {
  assert.equal(normalizeModelKey("GPT-6.2"), "gpt62");
  assert.equal(normalizeModelKey("gpt-6-2-thinking"), "gpt62");
  assert.equal(normalizeModelKey("GPT-5.6\n将于 12月23日 下线"), "gpt56");

  const pickerItems = [
    { label: "GPT-6.2", selected: true },
    { label: "GPT-6", selected: false },
    { label: "GPT-5.6", selected: false },
  ];
  assert.equal(matchChatGptModel("gpt-6-2-thinking", pickerItems)?.label, "GPT-6.2");
  assert.equal(matchChatGptModel("gpt-6.2", pickerItems)?.label, "GPT-6.2");
  assert.equal(matchChatGptModel("GPT-5.6", pickerItems)?.label, "GPT-5.6");
  assert.equal(matchChatGptModel("unknown-model", pickerItems), null);
});

test("extractConversationMessages walks current_node chain and skips reasoning_recap nodes", () => {
  const raw = {
    title: "Demo Chat",
    current_node: "msg-3",
    mapping: {
      root: { id: "root", parent: null, message: null },
      "msg-1": {
        id: "msg-1",
        parent: "root",
        message: {
          id: "msg-1",
          author: { role: "user" },
          content: { content_type: "text", parts: ["Hello ChatGPT"] },
          status: "finished_successfully",
        },
      },
      "msg-2": {
        id: "msg-2",
        parent: "msg-1",
        message: {
          id: "msg-2",
          author: { role: "assistant" },
          content: { content_type: "reasoning_recap", parts: ["Thought for 2s"] },
        },
      },
      "msg-3": {
        id: "msg-3",
        parent: "msg-2",
        message: {
          id: "msg-3",
          author: { role: "assistant" },
          content: { content_type: "text", parts: ["Hi there!"] },
          metadata: { model_slug: "gpt-6-2-thinking" },
          status: "finished_successfully",
        },
      },
      "dead-branch": {
        id: "dead-branch",
        parent: "msg-1",
        message: {
          id: "dead-branch",
          author: { role: "assistant" },
          content: { content_type: "text", parts: ["Regenerated old branch"] },
        },
      },
    },
  };

  const messages = extractConversationMessages(raw);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].content, "Hello ChatGPT");
  assert.equal(messages[1].role, "assistant");
  assert.equal(messages[1].content, "Hi there!");
  assert.equal(messages[1].modelSlug, "gpt-6-2-thinking");
});

test("ChatGPTDesktopAdapter.status reports actionable hint when process runs without CDP", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "damcp-chatgpt-"));
  try {
    const adapter = new ChatGPTDesktopAdapter(
      {
        storeDir,
        chatgpt: {
          exe: "",
          cdpPort: 9229,
          cdpUrl: "http://127.0.0.1:9229",
          defaultModel: "",
        },
      },
      {
        inspectCdp: async () => {
          throw new Error("ECONNREFUSED");
        },
        isProcessRunning: () => true,
      }
    );

    const st = await adapter.status();
    assert.equal(st.available, false);
    assert.equal(st.processRunning, true);
    assert.match(st.hint, /remote-debugging-port=9229/);
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});

test("ChatGPTDesktopAdapter lists models, reads conversations, and executes runTask via mocked CDP", async () => {
  const storeDir = mkdtempSync(join(tmpdir(), "damcp-chatgpt-"));
  try {
    let pollCount = 0;
    const insertedTexts = [];
    const pressedKeys = [];

    const mockMainSession = {
      async eval(expr) {
        if (expr.includes("modeBtn")) {
          return { title: "ChatGPT", mode: "chatgpt", hasComposer: true, modelButtonText: "高" };
        }
        if (expr.includes("新聊天") && expr.includes("btn.click()")) {
          return true;
        }
        if (expr.includes('button[aria-label*="ChatGPT 模型"]')) {
          return { x: 100, y: 100 };
        }
        if (expr.includes('[role="menuitemradio"]')) {
          return [
            { label: "GPT-6.2", note: "", selected: true, x: 120, y: 140 },
            { label: "GPT-6", note: "", selected: false, x: 120, y: 180 },
          ];
        }
        if (expr.includes("querySelectorAll('[data-response-body]')") && !expr.includes("stopVisible")) {
          return [];
        }
        if (expr.includes("ed.focus()")) {
          return true;
        }
        if (expr.includes("composerStillHasText") || expr.includes("innerText || \"\").trim().length > 0")) {
          return false;
        }
        if (expr.includes("stopVisible")) {
          pollCount++;
          return {
            bodies: [
              {
                id: "msg-reply-1",
                text: "CHATGPT_OK",
                localConversationId: "local-chatgpt:abc",
                turnState: pollCount >= 1 ? "complete" : "streaming",
              },
            ],
            stopVisible: false,
            title: "Greeting",
          };
        }
        return null;
      },
      async click() {},
      async insertText(t) {
        insertedTexts.push(t);
      },
      async pressKey(k) {
        pressedKeys.push(k);
      },
    };

    const mockWebviewSession = {
      async eval(expr) {
        if (expr.includes("/api/auth/session") && !expr.includes("Authorization")) {
          return { authenticated: true, planType: "plus", expires: "2027-01-01T00:00:00Z" };
        }
        if (expr.includes("/backend-api/models")) {
          return {
            ok: true,
            status: 200,
            data: {
              models: [
                { slug: "gpt-6-2-thinking", title: "GPT-6.2", max_tokens: 262144, tags: [] },
                { slug: "gpt-6", title: "GPT-6", max_tokens: 52815, tags: [] },
                { slug: "secret-alpha", title: "Alpha", max_tokens: 1000, tags: ["hidden"] },
              ],
            },
          };
        }
        if (expr.includes("/backend-api/conversations")) {
          return {
            ok: true,
            status: 200,
            data: {
              total: 1,
              items: [{ id: "conv-server-1", title: "Greeting", update_time: "2026-12-13T11:00:00Z" }],
            },
          };
        }
        if (expr.includes("/backend-api/conversation/conv-server-1")) {
          return {
            ok: true,
            status: 200,
            data: {
              title: "Greeting",
              default_model_slug: "gpt-6-2-thinking",
              current_node: "msg-reply-1",
              mapping: {
                "msg-u": {
                  id: "msg-u",
                  parent: null,
                  message: {
                    id: "msg-u",
                    author: { role: "user" },
                    content: { content_type: "text", parts: ["Say CHATGPT_OK"] },
                  },
                },
                "msg-reply-1": {
                  id: "msg-reply-1",
                  parent: "msg-u",
                  message: {
                    id: "msg-reply-1",
                    author: { role: "assistant" },
                    content: { content_type: "text", parts: ["CHATGPT_OK"] },
                    metadata: { model_slug: "gpt-6-2-thinking" },
                  },
                },
              },
            },
          };
        }
        return { ok: false, status: 404 };
      },
    };

    const adapter = new ChatGPTDesktopAdapter(
      {
        storeDir,
        chatgpt: {
          exe: "",
          cdpPort: 9229,
          cdpUrl: "http://127.0.0.1:9229",
          defaultModel: "",
        },
      },
      {
        inspectCdp: async () => ({
          version: { Browser: "Chrome/159.0" },
          targets: [
            { type: "page", title: "ChatGPT", url: "app://-/index.html", webSocketDebuggerUrl: "ws://main" },
            {
              type: "webview",
              title: "auth",
              url: "https://chatgpt.com/api/auth/session",
              webSocketDebuggerUrl: "ws://webview",
            },
          ],
        }),
        withSession: async (wsUrl, fn) => fn(wsUrl === "ws://main" ? mockMainSession : mockWebviewSession),
        isProcessRunning: () => true,
      }
    );

    const status = await adapter.status();
    assert.equal(status.available, true);
    assert.equal(status.authenticated, true);
    assert.equal(status.planType, "plus");
    assert.equal(status.modelCount, 2);

    const models = await adapter.listModels();
    assert.equal(models.length, 2);
    assert.equal(models[0].inDesktopPicker, true);

    const convs = await adapter.listConversations({ limit: 5 });
    assert.equal(convs.items.length, 1);
    assert.equal(convs.items[0].id, "conv-server-1");

    const read = await adapter.readConversation("conv-server-1");
    assert.equal(read.messages.length, 2);
    assert.equal(read.messages[1].content, "CHATGPT_OK");

    const taskRes = await adapter.runTask({ prompt: "Say CHATGPT_OK", model: "GPT-6.2" });
    assert.equal(taskRes.status, "completed");
    assert.equal(taskRes.sessionId, "conv-server-1");
    assert.equal(taskRes.output, "CHATGPT_OK");
    assert.equal(taskRes.model, "gpt-6-2-thinking");
    assert.deepEqual(insertedTexts, ["Say CHATGPT_OK"]);
    assert.ok(pressedKeys.includes("Enter"));
  } finally {
    rmSync(storeDir, { recursive: true, force: true });
  }
});
