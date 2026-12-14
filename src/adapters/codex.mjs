import { existsSync } from "node:fs";
import { spawnDetached } from "../core/discovery.mjs";
import { JsonRpcStdioClient } from "../core/jsonRpcStdio.mjs";

const DEFAULT_TIMEOUT_MS = 180_000;
const RPC_TIMEOUT_MS = 30_000;

/**
 * Adapter for desktop Codex via `codex app-server --stdio` (JSON-RPC 2.0).
 * Shares native `~/.codex` threads and configuration with Codex CLI and Desktop.
 */
export class CodexAdapter {
  constructor(config) {
    this.id = "codex";
    this.displayName = "Codex";
    this.config = config.codex;
    this.initialized = false;
    this.initPromise = null;
    this.serverInfo = null;
    /** @type {Map<string, { onNotification: (method: string, params: any) => void, approvalPolicy: string }>} */
    this.threadWatchers = new Map();
    this.rpc = new JsonRpcStdioClient({
      spawnSpec: () => this._spawnSpec(),
      onNotification: (method, params) => this._handleNotification(method, params),
      onServerRequest: (method, params) => this._handleServerRequest(method, params),
      onExit: () => {
        this.initialized = false;
      },
    });
  }

  _spawnSpec() {
    if (this.config.jsEntry && existsSync(this.config.jsEntry)) {
      return {
        command: this.config.nodeBin,
        args: [this.config.jsEntry, "app-server", "--stdio"],
        shell: false,
      };
    }
    return {
      command: this.config.bin,
      args: ["app-server", "--stdio"],
      shell: process.platform === "win32",
    };
  }

  async ensureConnected() {
    if (this.rpc.isRunning && this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      this.rpc.start();
      this.serverInfo = await this.rpc.request(
        "initialize",
        {
          clientInfo: {
            name: "desktop-agent-mcp",
            title: "Desktop Agent MCP",
            version: "1.0.0",
          },
          capabilities: { experimentalApi: true },
        },
        20_000
      );
      this.rpc.notify("initialized", {});
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  async request(method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
    await this.ensureConnected();
    return this.rpc.request(method, params, timeoutMs);
  }

  _handleNotification(method, params) {
    const threadId = params.threadId || params.thread?.id;
    if (threadId && this.threadWatchers.has(threadId)) {
      this.threadWatchers.get(threadId).onNotification(method, params);
    }
  }

  _handleServerRequest(method, params) {
    const threadId = params.threadId || params.conversationId;
    const policy = this.threadWatchers.get(threadId)?.approvalPolicy || "on-request";
    const autoAccept = policy === "never" || policy === "auto-accept";

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "item/fileChange/requestApproval"
    ) {
      return { decision: autoAccept ? "accept" : "decline" };
    }
    if (method === "execCommandApproval" || method === "applyPatchApproval") {
      return { decision: autoAccept ? "approved" : "denied" };
    }
    if (method === "item/permissions/requestApproval") {
      return { permissions: autoAccept ? params.permissions || {} : {}, scope: "turn" };
    }
    if (method === "item/tool/requestUserInput") {
      return { answers: {} };
    }

    const err = new Error(`Unsupported server request in MCP bridge: ${method}`);
    err.code = -32601;
    throw err;
  }

  launch() {
    if (this.config.jsEntry && existsSync(this.config.jsEntry)) {
      const pid = spawnDetached(this.config.nodeBin, [this.config.jsEntry, "app"]);
      return { provider: this.id, launched: true, command: "codex app", pid };
    }
    const pid = spawnDetached(this.config.bin, ["app"], { shell: process.platform === "win32" });
    return { provider: this.id, launched: true, command: "codex app", pid };
  }

  async status() {
    try {
      await this.ensureConnected();
      const [accountRes, modelsRes, configRes] = await Promise.allSettled([
        this.request("account/read", { refreshToken: false }, 10_000),
        this.request("model/list", { limit: 100 }, 10_000),
        this.request("config/read", { includeLayers: false }, 10_000),
      ]);
      const account = accountRes.status === "fulfilled" ? accountRes.value?.account : null;
      const models = modelsRes.status === "fulfilled" ? modelsRes.value?.data || modelsRes.value?.models || [] : [];
      const currentDefaultModel =
        configRes.status === "fulfilled" ? configRes.value?.config?.model || null : null;

      return {
        available: true,
        transport: "codex app-server (JSON-RPC 2.0 over stdio)",
        userAgent: this.serverInfo?.userAgent || null,
        defaultModel: currentDefaultModel,
        account: account
          ? { type: account.type, planType: account.planType || null }
          : null,
        modelCount: Array.isArray(models) ? models.length : 0,
        codexHome: this.config.home,
      };
    } catch (err) {
      return {
        available: false,
        error: err.message,
        codexBin: this.config.jsEntry || this.config.bin,
      };
    }
  }

  async listModels() {
    const [modelsRes, configRes] = await Promise.allSettled([
      this.request("model/list", { limit: 100 }),
      this.request("config/read", { includeLayers: false }),
    ]);
    if (modelsRes.status === "rejected") throw modelsRes.reason;
    const configuredDefault =
      configRes.status === "fulfilled" ? configRes.value?.config?.model || null : null;
    const items = modelsRes.value?.data || modelsRes.value?.models || [];

    return items.map((m) => {
      const id = m.id || m.model || m.slug;
      return {
        id,
        displayName: m.displayName || m.name || id,
        description: m.description || "",
        isDefault: configuredDefault ? id === configuredDefault : Boolean(m.isDefault),
        defaultReasoningEffort: m.defaultReasoningEffort || null,
      };
    });
  }

  async setDefaultModel(model, { effort } = {}) {
    await this.ensureConnected();
    const writes = [
      this.request("config/value/write", {
        keyPath: "model",
        value: model,
        mergeStrategy: "replace",
      }),
    ];
    if (effort) {
      writes.push(
        this.request("config/value/write", {
          keyPath: "model_reasoning_effort",
          value: effort,
          mergeStrategy: "replace",
        })
      );
    }
    await Promise.all(writes);
    return {
      provider: this.id,
      defaultModel: model,
      ...(effort ? { defaultEffort: effort } : {}),
      persistedTo: "Codex user config (~/.codex/config.toml)",
    };
  }

  async listThreads({ limit = 20, archived = false, cwd } = {}) {
    const params = { limit, archived };
    if (cwd) params.cwd = cwd;
    const res = await this.request("thread/list", params);
    const items = res?.data || res?.threads || [];
    return items.map((t) => ({
      id: t.id,
      name: (t.name || t.preview || "(untitled)").slice(0, 160),
      cwd: t.cwd || null,
      modelProvider: t.modelProvider || null,
      createdAt: t.createdAt || null,
      updatedAt: t.updatedAt || null,
      status: t.status || null,
    }));
  }

  async readThread(threadId, includeTurns = true) {
    return this.request("thread/read", { threadId, includeTurns });
  }

  async interruptTurn(threadId, turnId) {
    return this.request("turn/interrupt", { threadId, turnId });
  }

  /**
   * Shared turn event collector for both `turn/start` and `review/start`.
   */
  _collectTurn({ threadId, approvalPolicy, timeoutMs, signal, onEvent, onProgress, startRpc }) {
    const deltas = [];
    const completedMessages = [];
    const reasoningDeltas = [];
    const toolActivity = [];
    let turnId = null;
    let turnError = null;

    if (this.threadWatchers.has(threadId)) {
      return Promise.reject(
        new Error(`Codex thread ${threadId} already has an active turn in this MCP server. Wait for it or cancel it first.`)
      );
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      // Declared up-front so cleanup() never hits a TDZ ReferenceError when aborting early.
      let timer = null;

      const cleanup = () => {
        this.threadWatchers.delete(threadId);
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const finish = (status, extra = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        const output =
          completedMessages.length > 0 ? completedMessages.join("\n\n") : deltas.join("");
        resolve({
          provider: this.id,
          status,
          sessionId: threadId,
          threadId,
          turnId,
          output: output.trim(),
          reasoning: reasoningDeltas.join("").trim() || undefined,
          toolActivity,
          error: turnError || extra.error || undefined,
        });
      };

      const interruptSafely = async () => {
        if (!turnId) return;
        try {
          await this.interruptTurn(threadId, turnId);
        } catch {
          // ignore interrupt failures on already-completed turns
        }
      };

      const onAbort = () => {
        interruptSafely()
          .catch(() => {})
          .finally(() => finish("cancelled", { error: "Task cancelled by caller" }));
      };

      if (signal?.aborted) {
        finish("cancelled", { error: "Task cancelled before the turn started" });
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        interruptSafely()
          .catch(() => {})
          .finally(() => finish("timeout", { error: `Codex turn timed out after ${timeoutMs}ms` }));
      }, timeoutMs);

      this.threadWatchers.set(threadId, {
        approvalPolicy,
        onNotification: (method, params) => {
          onEvent?.({ method, params });

          if (method === "turn/started" && params.turn?.id) {
            turnId = params.turn.id;
          } else if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
            deltas.push(params.delta);
            onProgress?.(deltas.join(""));
          } else if (
            (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") &&
            typeof params.delta === "string"
          ) {
            reasoningDeltas.push(params.delta);
          } else if (method === "item/completed" && params.item) {
            const item = params.item;
            if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
              completedMessages.push(item.text);
            } else if (item.type === "commandExecution") {
              toolActivity.push({
                type: "command",
                command: item.command || item.parsedCmd || "",
                exitCode: item.exitCode ?? null,
                status: item.status || null,
              });
            } else if (item.type === "fileChange") {
              toolActivity.push({
                type: "fileChange",
                changes: item.changes?.map((c) => c.path || c.kind) || [],
                status: item.status || null,
              });
            }
          } else if (method === "error") {
            turnError = params.error?.message || params.message || JSON.stringify(params);
          } else if (method === "turn/completed") {
            const rawStatus = params.turn?.status || "completed";
            if (params.turn?.error?.message) turnError = params.turn.error.message;
            const mapped =
              rawStatus === "failed" ? "failed" : rawStatus === "interrupted" ? "cancelled" : "completed";
            finish(mapped);
          }
        },
      });

      startRpc()
        .then((res) => {
          if (res?.turn?.id && !turnId) turnId = res.turn.id;
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(err);
          }
        });
    });
  }

  async runTask({
    prompt,
    cwd = process.cwd(),
    sessionId,
    model,
    effort,
    sandbox = "workspace-write",
    approvalPolicy = "never",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    onEvent,
    onProgress,
  }) {
    await this.ensureConnected();
    if (signal?.aborted) {
      return { provider: this.id, status: "cancelled", sessionId: sessionId || null, output: "", error: "Task cancelled before execution" };
    }

    let activeThreadId = sessionId;
    if (activeThreadId) {
      const resumed = await this.request("thread/resume", {
        threadId: activeThreadId,
        cwd,
        sandbox,
        approvalPolicy,
        ...(model ? { model } : {}),
      });
      activeThreadId = resumed?.thread?.id || activeThreadId;
    } else {
      const started = await this.request("thread/start", {
        cwd,
        sandbox,
        approvalPolicy,
        ...(model ? { model } : {}),
      });
      activeThreadId = started?.thread?.id;
      if (!activeThreadId) {
        throw new Error(`Codex thread/start returned no thread ID: ${JSON.stringify(started)}`);
      }
    }

    return this._collectTurn({
      threadId: activeThreadId,
      approvalPolicy,
      timeoutMs,
      signal,
      onEvent,
      onProgress,
      startRpc: () =>
        this.request(
          "turn/start",
          {
            threadId: activeThreadId,
            cwd,
            input: [{ type: "text", text: prompt }],
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          },
          RPC_TIMEOUT_MS
        ),
    });
  }

  async runReview({
    cwd = process.cwd(),
    target = { type: "uncommittedChanges" },
    model,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    onEvent,
    onProgress,
  }) {
    await this.ensureConnected();

    const started = await this.request("thread/start", {
      cwd,
      sandbox: "read-only",
      approvalPolicy: "never",
      ...(model ? { model } : {}),
    });
    const activeThreadId = started?.thread?.id;
    if (!activeThreadId) {
      throw new Error("Codex thread/start failed for review");
    }

    return this._collectTurn({
      threadId: activeThreadId,
      approvalPolicy: "never",
      timeoutMs,
      signal,
      onEvent,
      onProgress,
      startRpc: () =>
        this.request("review/start", { threadId: activeThreadId, delivery: "inline", target }, RPC_TIMEOUT_MS),
    });
  }

  close() {
    this.initialized = false;
    this.rpc.close();
  }
}
