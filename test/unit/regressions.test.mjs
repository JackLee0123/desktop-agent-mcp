import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderRegistry } from "../../src/core/provider.mjs";
import { TaskOrchestrator } from "../../src/orchestrator.mjs";
import { JsonRpcStdioClient } from "../../src/core/jsonRpcStdio.mjs";
import { callStreamableMcp, fetchJsonOrSse } from "../../src/core/httpClient.mjs";
import { killProcessTree } from "../../src/core/process.mjs";
import { CodexAdapter } from "../../src/adapters/codex.mjs";
import { DeepSeekHarnessAdapter } from "../../src/adapters/deepseek.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "dam-test-"));
  return {
    storeDir: dir,
    codex: { nodeBin: process.execPath, jsEntry: "", bin: "codex-not-installed", home: dir },
    deepseekHarness: {
      exe: "",
      asarPath: "",
      cliScript: "",
      cliCmd: "",
      home: dir,
      sessionMcpStateFile: join(dir, "none.json"),
      workspaceStateFile: join(dir, "none.json"),
    },
  };
}

test("orchestrator keeps 'cancelled' even if the adapter later reports 'completed'", async () => {
  const registry = createProviderRegistry([
    {
      id: "codex",
      async runTask() {
        await sleep(30); // ignores the abort signal on purpose
        return { status: "completed", output: "late" };
      },
    },
  ]);
  const orch = new TaskOrchestrator(registry);
  const started = await orch.delegateTask({ provider: "codex", prompt: "x", wait: false });
  orch.cancelTask(started.taskId);
  const final = await orch.waitForTask(started.taskId, 1000);
  assert.equal(final.status, "cancelled");
  await sleep(50);
  assert.equal(orch.getTaskStatus(started.taskId).status, "cancelled");
});

test("orchestrator exposes partialOutput while running and forwards progress", async () => {
  let release;
  const registry = createProviderRegistry([
    {
      id: "deepseek_harness",
      async runTask({ onProgress, onEvent }) {
        onEvent?.({});
        onProgress?.("partial answer");
        await new Promise((r) => (release = r));
        return { status: "completed", output: "full answer" };
      },
    },
  ]);
  const orch = new TaskOrchestrator(registry);
  const progress = [];
  const started = await orch.delegateTask(
    { provider: "deepseek_harness", prompt: "x", wait: false },
    { onProgress: (p) => progress.push(p) }
  );
  const running = orch.getTaskStatus(started.taskId);
  assert.equal(running.status, "running");
  assert.equal(running.partialOutput, "partial answer");
  assert.ok(progress.length >= 2);
  release();
  const done = await orch.waitForTask(started.taskId, 1000);
  assert.equal(done.output, "full answer");
  assert.equal(done.partialOutput, undefined);
});

test("orchestrator cancels a synchronous task when the MCP client aborts the request", async () => {
  let sawAbort = false;
  const registry = createProviderRegistry([
    {
      id: "cherry_studio",
      runTask: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            sawAbort = true;
            resolve({ status: "cancelled", output: "" });
          });
        }),
    },
  ]);
  const orch = new TaskOrchestrator(registry);
  const client = new AbortController();
  const pending = orch.delegateTask({ provider: "cherry_studio", prompt: "x" }, { signal: client.signal });
  await sleep(10);
  client.abort();
  const res = await pending;
  assert.equal(res.status, "cancelled");
  assert.equal(sawAbort, true);
});

test("broadcastTask validates providers and model map", async () => {
  const registry = createProviderRegistry([
    { id: "codex", async runTask({ model }) { return { status: "completed", model, output: "a" }; } },
    { id: "chatgpt", async runTask({ model }) { return { status: "completed", model, output: "b" }; } },
  ]);
  const orch = new TaskOrchestrator(registry);
  await assert.rejects(() => orch.broadcastTask({ providers: ["codex", "nope"], prompt: "x" }), /Unknown provider/);
  await assert.rejects(
    () => orch.broadcastTask({ providers: ["codex"], prompt: "x", models: { chatgpt: "m" } }),
    /not listed/
  );
  const res = await orch.broadcastTask({ providers: ["codex", "chatgpt"], prompt: "x", models: { chatgpt: "m1" } });
  assert.equal(res.results.find((r) => r.provider === "chatgpt").model, "m1");
  assert.equal(res.results.find((r) => r.provider === "codex").model, null);
});

test("Codex _collectTurn with an already-aborted signal resolves 'cancelled' instead of throwing", async () => {
  const codex = new CodexAdapter(fakeConfig());
  const ac = new AbortController();
  ac.abort();
  let started = false;
  const res = await codex._collectTurn({
    threadId: "thr-1",
    approvalPolicy: "never",
    timeoutMs: 1000,
    signal: ac.signal,
    startRpc: async () => {
      started = true;
    },
  });
  assert.equal(res.status, "cancelled");
  assert.equal(started, false);
  assert.equal(codex.threadWatchers.size, 0);
});

test("Codex _collectTurn rejects a second concurrent turn on the same thread", async () => {
  const codex = new CodexAdapter(fakeConfig());
  codex.interruptTurn = async () => {};
  const first = codex._collectTurn({
    threadId: "thr-2",
    approvalPolicy: "never",
    timeoutMs: 50,
    startRpc: async () => ({}),
  });
  await assert.rejects(
    () => codex._collectTurn({ threadId: "thr-2", approvalPolicy: "never", timeoutMs: 50, startRpc: async () => ({}) }),
    /already has an active turn/
  );
  const res = await first;
  assert.equal(res.status, "timeout");
});

test("DeepSeek runTask returns 'cancelled' for a pre-aborted signal without spawning", async () => {
  const dsh = new DeepSeekHarnessAdapter(fakeConfig());
  let spawned = false;
  dsh._spawnSpec = () => {
    spawned = true;
    throw new Error("should not spawn");
  };
  const ac = new AbortController();
  ac.abort();
  const res = await dsh.runTask({ prompt: "x", signal: ac.signal });
  assert.equal(res.status, "cancelled");
  assert.equal(spawned, false);
});

test("DeepSeek runTask survives EPIPE when the CLI exits before reading stdin", async () => {
  const dsh = new DeepSeekHarnessAdapter(fakeConfig());
  dsh._spawnSpec = () => ({
    command: process.execPath,
    args: ["-e", "process.stderr.write('boom'); process.exit(3)"],
    shell: false,
    env: process.env,
  });
  const res = await dsh.runTask({ prompt: "x".repeat(8 * 1024 * 1024), timeoutMs: 10_000 });
  assert.equal(res.status, "failed");
  assert.match(res.error, /boom|exited/);
});

test("JsonRpcStdioClient restart is not clobbered by the previous process exit", async () => {
  const script = `require("node:readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: "ok" }) + "\\n");
  });`;
  const client = new JsonRpcStdioClient({
    spawnSpec: () => ({ command: process.execPath, args: ["-e", script] }),
  });
  try {
    client.start();
    client.start(); // kills the first process; its late exit event must be ignored
    await sleep(400);
    assert.equal(client.isRunning, true);
    assert.equal(await client.request("ping", {}, 5000), "ok");
  } finally {
    client.close();
  }
});

test("JsonRpcStdioClient reports spawn failures as not running", async () => {
  const client = new JsonRpcStdioClient({
    spawnSpec: () => ({ command: "definitely-not-a-real-binary-xyz" }),
  });
  client.start();
  await assert.rejects(() => client.request("ping", {}, 3000));
  await sleep(50);
  assert.equal(client.isRunning, false);
  client.close();
});

test("killProcessTree terminates a running child process", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise((r) => child.on("exit", r));
  await sleep(100);
  killProcessTree(child);
  await Promise.race([exited, sleep(5000).then(() => assert.fail("child did not exit"))]);
});

test("callStreamableMcp sends notifications/initialized and picks the matching SSE response", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      seen.push({ method: msg.method, session: req.headers["mcp-session-id"] || null });
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-1" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } }));
      } else if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: ["a"] } })}\n\n`);
        res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\n\n`);
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  try {
    const result = await callStreamableMcp({ url, method: "tools/list" });
    assert.deepEqual(result, { tools: ["a"] });
    assert.deepEqual(
      seen.map((s) => s.method),
      ["initialize", "notifications/initialized", "tools/list"]
    );
    assert.equal(seen[2].session, "sess-1");
  } finally {
    server.close();
  }
});

test("fetchJsonOrSse times out instead of hanging forever", async () => {
  const server = createServer(() => {
    /* never respond */
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await assert.rejects(
      () => fetchJsonOrSse(`http://127.0.0.1:${server.address().port}/`, { timeoutMs: 200 }),
      /timed out after 200ms/
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
