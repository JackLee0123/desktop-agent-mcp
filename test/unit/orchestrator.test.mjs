import test from "node:test";
import assert from "node:assert/strict";
import { createProviderRegistry } from "../../src/core/provider.mjs";
import { TaskOrchestrator } from "../../src/orchestrator.mjs";

function makeMockAdapter(id, impl) {
  return {
    id,
    runTask: impl,
    close() {},
  };
}

test("TaskOrchestrator handles synchronous delegation cleanly", async () => {
  const registry = createProviderRegistry([
    makeMockAdapter("codex", async ({ prompt, onEvent }) => {
      onEvent?.({ type: "delta" });
      return { status: "completed", sessionId: "thr-1", output: `echo:${prompt}` };
    }),
  ]);
  const orch = new TaskOrchestrator(registry);

  const res = await orch.delegateTask({ provider: "codex", prompt: "hello", wait: true });
  assert.equal(res.status, "completed");
  assert.equal(res.sessionId, "thr-1");
  assert.equal(res.output, "echo:hello");
  assert.equal(res.eventCount, 1);
});

test("TaskOrchestrator supports async background delegation and task_wait", async () => {
  const registry = createProviderRegistry([
    makeMockAdapter("cherry_studio", async () => {
      await new Promise((r) => setTimeout(r, 40));
      return { status: "completed", sessionId: "cherry-1", output: "done" };
    }),
  ]);
  const orch = new TaskOrchestrator(registry);

  const started = await orch.delegateTask({
    provider: "cherry_studio",
    prompt: "async job",
    wait: false,
  });
  assert.equal(started.status, "running");

  const done = await orch.waitForTask(started.taskId, 5000);
  assert.equal(done.status, "completed");
  assert.equal(done.output, "done");
});

test("TaskOrchestrator propagates AbortSignal on cancelTask", async () => {
  let aborted = false;
  const registry = createProviderRegistry([
    makeMockAdapter("deepseek_harness", ({ signal }) => {
      return new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ status: "cancelled", output: "" });
        });
      });
    }),
  ]);
  const orch = new TaskOrchestrator(registry);

  const started = await orch.delegateTask({
    provider: "deepseek_harness",
    prompt: "long job",
    wait: false,
  });
  const cancelled = orch.cancelTask(started.taskId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(aborted, true);
});
