import { randomUUID } from "node:crypto";

const MAX_RETAINED_TASKS = 100;
const PARTIAL_OUTPUT_LIMIT = 4000;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled", "timeout"]);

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

  /**
   * @param {object} input delegate_task arguments
   * @param {object} [hooks]
   * @param {AbortSignal} [hooks.signal] external signal (e.g. MCP client request cancellation)
   * @param {(info: { taskId: string, provider: string, eventCount: number, partialOutput: string|null }) => void} [hooks.onProgress]
   */
  async delegateTask(input, { signal: externalSignal, onProgress } = {}) {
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
      partialOutput: null,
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

    const emitProgress = () => {
      try {
        onProgress?.({
          taskId,
          provider,
          eventCount: record.eventCount,
          partialOutput: record.partialOutput,
        });
      } catch {
        // progress reporting must never break the task
      }
    };

    // Only synchronous waits are tied to the MCP request lifetime; async tasks outlive the request.
    let detachExternal = null;
    if (wait && externalSignal) {
      const onExternalAbort = () => this._abortRecord(record, "Cancelled by MCP client");
      if (externalSignal.aborted) onExternalAbort();
      else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        detachExternal = () => externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }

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
            emitProgress();
          },
          onProgress: (text) => {
            if (typeof text !== "string") return;
            record.partialOutput =
              text.length > PARTIAL_OUTPUT_LIMIT ? `…${text.slice(-PARTIAL_OUTPUT_LIMIT)}` : text;
            emitProgress();
          },
        });

        // A cancelled task stays cancelled even if the adapter returns a late "completed" result.
        const cancelled = record.status === "cancelled" || controller.signal.aborted;
        record.status = cancelled ? "cancelled" : result?.status || "completed";
        record.sessionId = result?.sessionId || result?.threadId || record.sessionId;
        record.model = result?.model || record.model;
        record.output = result?.output ?? record.partialOutput ?? "";
        record.reasoning = result?.reasoning ?? null;
        record.usage = result?.usage ?? null;
        record.toolActivity = result?.toolActivity ?? [];
        record.error = result?.error ?? record.error ?? null;
      } catch (err) {
        record.status = controller.signal.aborted ? "cancelled" : "failed";
        record.error = record.error || err?.message || String(err);
        if (record.output === null && record.partialOutput) record.output = record.partialOutput;
      } finally {
        record.finishedAt = record.finishedAt || new Date().toISOString();
        detachExternal?.();
      }
      return this._toPublicView(record);
    };

    record._promise = execute();
    this.tasks.set(taskId, record);
    this._pruneHistory();

    return wait ? await record._promise : this._toPublicView(record);
  }

  /**
   * Fan out the same prompt to several providers in parallel and collect every result.
   */
  async broadcastTask({ providers, models = {}, wait = true, ...rest }, hooks = {}) {
    const unique = Array.from(new Set(providers || []));
    if (unique.length === 0) throw new Error("`providers` must contain at least one provider.");
    // Validate up-front so a typo fails fast instead of producing a partial fan-out.
    for (const p of unique) this.registry.get(p);
    const strayModelKeys = Object.keys(models).filter((k) => !unique.includes(k));
    if (strayModelKeys.length) {
      throw new Error(`\`models\` contains providers not listed in \`providers\`: ${strayModelKeys.join(", ")}`);
    }

    const started = await Promise.all(
      unique.map((provider) =>
        this.delegateTask(
          { ...rest, provider, ...(models[provider] ? { model: models[provider] } : {}), wait: false },
          { onProgress: hooks.onProgress }
        )
      )
    );

    if (!wait) {
      return { mode: "async", tasks: started };
    }

    const onExternalAbort = () => {
      for (const t of started) {
        try {
          this.cancelTask(t.taskId);
        } catch {}
      }
    };
    if (hooks.signal?.aborted) onExternalAbort();
    hooks.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const results = await Promise.all(started.map((t) => this.tasks.get(t.taskId)._promise));
      return {
        mode: "sync",
        summary: Object.fromEntries(results.map((r) => [r.provider, r.status])),
        results,
      };
    } finally {
      hooks.signal?.removeEventListener("abort", onExternalAbort);
    }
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

  /**
   * Wait until any (or all) of the given tasks finish.
   */
  async waitForTasks(taskIds, { mode = "all", timeoutMs = 120_000 } = {}) {
    const records = Array.from(new Set(taskIds)).map((id) => this._requireTask(id));
    const promises = records.map((r) => r._promise);

    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve("__timeout__"), timeoutMs);
    });

    const race = mode === "any" ? Promise.race(promises) : Promise.all(promises);
    const outcome = await Promise.race([race, timeout]);
    clearTimeout(timer);

    const tasks = records.map((r) => this._toPublicView(r));
    return {
      mode,
      waitTimedOut: outcome === "__timeout__",
      finished: tasks.filter((t) => TERMINAL_STATUSES.has(t.status)).map((t) => t.taskId),
      running: tasks.filter((t) => t.status === "running").map((t) => t.taskId),
      tasks,
    };
  }

  cancelTask(taskId) {
    const record = this._requireTask(taskId);
    this._abortRecord(record, "Task cancelled by caller");
    return this._toPublicView(record);
  }

  _abortRecord(record, reason) {
    if (record.status !== "running") return;
    record.status = "cancelled";
    record.error = reason;
    record.finishedAt = new Date().toISOString();
    record._controller.abort();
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

  /**
   * Remove finished tasks from history (optionally only those finished more than `olderThanMs` ago).
   */
  clearTasks({ olderThanMs } = {}) {
    const cutoff = olderThanMs ? Date.now() - olderThanMs : Infinity;
    let removed = 0;
    for (const [key, entry] of this.tasks) {
      if (entry.status === "running") continue;
      const finished = Date.parse(entry.finishedAt || entry.startedAt);
      if (finished <= cutoff) {
        this.tasks.delete(key);
        removed++;
      }
    }
    return { removed, remaining: this.tasks.size };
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
      elapsedMs:
        (record.finishedAt ? Date.parse(record.finishedAt) : Date.now()) - Date.parse(record.startedAt),
    };

    if (compact) {
      const preview = record.output ?? record.partialOutput;
      return {
        ...base,
        promptPreview: record.prompt,
        outputPreview: preview ? preview.slice(0, 200) : null,
        error: record.error,
      };
    }

    return {
      ...base,
      output: record.output,
      ...(record.status === "running" && record.partialOutput
        ? { partialOutput: record.partialOutput }
        : {}),
      ...(record.reasoning ? { reasoning: record.reasoning } : {}),
      ...(record.usage ? { usage: record.usage } : {}),
      ...(record.toolActivity?.length ? { toolActivity: record.toolActivity } : {}),
      ...(record.error ? { error: record.error } : {}),
    };
  }
}
