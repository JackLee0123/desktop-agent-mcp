import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSseEvents } from "../../src/core/httpClient.mjs";
import { JsonFileStore } from "../../src/core/store.mjs";
import { JsonRpcStdioClient } from "../../src/core/jsonRpcStdio.mjs";
import { createProviderRegistry } from "../../src/core/provider.mjs";
import {
  parseDshModelsFromYaml,
  updateDshDefaultModelYaml,
} from "../../src/adapters/deepseekYaml.mjs";

test("parseSseEvents decodes JSON payloads and ignores [DONE] markers", () => {
  const sse = [
    "event: message",
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}',
    "",
    "event: message",
    'data: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}',
    "data: [DONE]",
  ].join("\n");

  const events = parseSseEvents(sse);
  assert.equal(events.length, 2);
  assert.equal(events[0].method, "notifications/progress");
  assert.deepEqual(events[1].result, { ok: true });
});

test("JsonFileStore performs atomic write and read round-trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "damcp-store-"));
  try {
    const store = new JsonFileStore(join(dir, "state.json"), { count: 0 });
    assert.deepEqual(store.read(), { count: 0 });
    store.write({ count: 42, model: "demo" });
    assert.deepEqual(store.read(), { count: 42, model: "demo" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseDshModelsFromYaml & updateDshDefaultModelYaml parse and update DSH profiles cleanly", () => {
  const sampleYaml = `
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      gateway:
        displayName: Gateway
        models:
          - id: vendor/model-alpha
            name: Model Alpha
          - id: vendor/model-beta
            name: Model Beta
      gateway-resp:
        models:
          - id: codex/model-gamma
            name: Model Gamma
- id: agent-default-model
  config:
    provider: gateway
    model: "vendor/model-alpha"
`;

  const parsed = parseDshModelsFromYaml(sampleYaml);
  assert.equal(parsed.models.length, 3);
  assert.deepEqual(parsed.defaultModel, { provider: "gateway", model: "vendor/model-alpha" });
  assert.equal(parsed.models[2].qualifiedId, "gateway-resp::codex/model-gamma");

  const updated = updateDshDefaultModelYaml(sampleYaml, "gateway-resp", "codex/model-gamma");
  const reparsed = parseDshModelsFromYaml(updated);
  assert.deepEqual(reparsed.defaultModel, {
    provider: "gateway-resp",
    model: "codex/model-gamma",
  });
  assert.equal(reparsed.models.length, 3);
});

test("JsonRpcStdioClient handles requests, notifications, and server-initiated requests", async () => {
  const echoScript = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      if (msg.method === "ping") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "server/tick", params: { n: 1 } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "approval/check", params: { ok: true } }) + "\\n");
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { pong: msg.params.val } }) + "\\n");
      }
    });
  `;

  const notifications = [];
  const serverRequests = [];

  const client = new JsonRpcStdioClient({
    spawnSpec: () => ({ command: process.execPath, args: ["-e", echoScript] }),
    onNotification: (method, params) => notifications.push({ method, params }),
    onServerRequest: (method, params) => {
      serverRequests.push({ method, params });
      return { decision: "accept" };
    },
  });

  try {
    client.start();
    const res = await client.request("ping", { val: "hello" }, 5000);
    assert.deepEqual(res, { pong: "hello" });
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "server/tick");
    assert.equal(serverRequests.length, 1);
    assert.equal(serverRequests[0].method, "approval/check");
  } finally {
    client.close();
  }
});

test("createProviderRegistry validates ids and lookup errors", () => {
  const reg = createProviderRegistry([{ id: "codex" }, { id: "cherry_studio" }]);
  assert.deepEqual(reg.ids(), ["codex", "cherry_studio"]);
  assert.equal(reg.get("codex").id, "codex");
  assert.throws(() => reg.get("nonexistent"), /Unknown provider/);
});
