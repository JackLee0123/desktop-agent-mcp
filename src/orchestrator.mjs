import { randomUUID } from "node:crypto";

const MAX_RETAINED_TASKS = 100;

/**
 * Provider-agnostic synchronous & asynchronous task orchestrator.
 * Inspired by T3 Code's `OrchestratorMcpService`.
 */
export class TaskOrchestrator {
  constructor(registry) {
    this.registry = registry;
    /** @type {Map<string, any>} */
    this.tasks = new Map();
  }

  async delegateTask(input) {
    const {
      provider,
      prompt,
      cwd = process.cwd(),
      sessionId,
      model,
      wait = true,
      ...providerOptions
    } = input;

    const adapter = this.registry.get(provider);
    const taskId = `task-${provider}-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();

    const record = {
      taskId,
      provider,
      status: "running",
      prompt: prompt.slice(0, 300),
      cwd,
      model: model || null,
      sessionId: sessionId || null,
      output: null,
      reasoning: null,
      usage: null,
      toolActivity: [],
      eventCount: 0,
      error: null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      _controller: controller,
      _promise: null,
    };

    const execute = async () => {
      try {
        const result = await adapter.runTask({
          prompt,
          cwd,
          sessionId,
          model,
          ...providerOptions,
          signal: controller.signal,
          onEvent: () => {
            record.eventCount++;
          },
        });

        record.status = result.status || "completed";
        record.sessionId = result.sessionId || result.threadId || record.sessionId;
        record.model = result.model || record.model;
        record.output = result.output ?? "";
        record.reasoning = result.reasoning ?? null;
        record.usage = result.usage ?? null;
        record.toolActivity = result.toolActivity ?? [];
        record.error = result.error ?? null;
        record.finishedAt = new Date().toISOString();
        return this._toPublicView(record);
      } catch (err) {
        record.status = controller.signal.aborted ? "cancelled" : "failed";
        record.error = err?.message || String(err);
        record.finishedAt = new Date().toISOString();
        return this._toPublicView(record);
      }
    };

    record._promise = execute();
    this.tasks.set(taskId, record);
    this._pruneHistory();

    return wait ? await record._promise : this._toPublicView(record);
  }

  getTaskStatus(taskId) {
    return this._toPublicView(this._requireTask(taskId));
  }

  async waitForTask(taskId, timeoutMs = 120_000) {
    const record = this._requireTask(taskId);
    if (record.status !== "running") return this._toPublicView(record);

    let timer;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        resolve({
          ...this._toPublicView(record),
          waitTimedOut: true,
          hint: "Task is still running. Call task_wait or task_status again later.",
        });
      }, timeoutMs);
    });

    const result = await Promise.race([record._promise, timeoutPromise]);
    clearTimeout(timer);
    return result;
  }

  cancelTask(taskId) {
    const record = this._requireTask(taskId);
    if (record.status === "running") {
      record._controller.abort();
      record.status = "cancelled";
      record.finishedAt = new Date().toISOString();
    }
    return this._toPublicView(record);
  }

  listTasks({ provider, status, limit = 20 } = {}) {
    let items = Array.from(this.tasks.values());
    if (provider) items = items.filter((t) => t.provider === provider);
    if (status) items = items.filter((t) => t.status === status);
    return items
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, limit)
      .map((r) => this._toPublicView(r, true));
  }

  _requireTask(taskId) {
    const record = this.tasks.get(taskId);
    if (!record) throw new Error(`Task not found: ${taskId}`);
    return record;
  }

  _pruneHistory() {
    if (this.tasks.size <= MAX_RETAINED_TASKS) return;
    for (const [key, entry] of this.tasks) {
      if (this.tasks.size <= MAX_RETAINED_TASKS) break;
      if (entry.status !== "running") this.tasks.delete(key);
    }
  }

  _toPublicView(record, compact = false) {
    const base = {
      taskId: record.taskId,
      provider: record.provider,
      status: record.status,
      sessionId: record.sessionId,
      model: record.model,
      cwd: record.cwd,
      eventCount: record.eventCount,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    };

    if (compact) {
      return {
        ...base,
        promptPreview: record.prompt,
        outputPreview: record.output ? record.output.slice(0, 200) : null,
        error: record.error,
      };
    }

    return {
      ...base,
      output: record.output,
      ...(record.reasoning ? { reasoning: record.reasoning } : {}),
      ...(record.usage ? { usage: record.usage } : {}),
      ...(record.toolActivity?.length ? { toolActivity: record.toolActivity } : {}),
      ...(record.error ? { error: record.error } : {}),
    };
  }
}
