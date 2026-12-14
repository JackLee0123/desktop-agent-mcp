import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnDetached } from "../core/discovery.mjs";
import { callStreamableMcp, fetchJsonOrSse } from "../core/httpClient.mjs";
import { JsonFileStore } from "../core/store.mjs";

const MAX_SESSION_MESSAGES = 40;
const DEFAULT_TIMEOUT_MS = 180_000;
const HEALTH_TIMEOUT_MS = 3_000;

/**
 * Adapter for Cherry Studio's built-in local API Server (default http://127.0.0.1:23333).
 * Supports OpenAI-compatible multi-turn chat completions, smart model resolution,
 * persisted default model preferences, Knowledge Base RAG search, and MCP server proxying.
 */
export class CherryStudioAdapter {
  constructor(config) {
    this.id = "cherry_studio";
    this.displayName = "Cherry Studio";
    this.config = config.cherryStudio;
    this.sessionStore = new JsonFileStore(join(config.storeDir, "cherry-sessions.json"), {});
    this.prefsStore = new JsonFileStore(join(config.storeDir, "cherry-preferences.json"), {});
    this.sessions = this.sessionStore.read();
    this.prefs = this.prefsStore.read();
  }

  _apiKey() {
    return process.env.CHERRY_API_KEY || this.config.apiKey || "";
  }

  _headers(extra = {}) {
    const headers = { "Content-Type": "application/json", ...extra };
    const key = this._apiKey();
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  }

  async _request(path, options = {}) {
    try {
      const { data } = await fetchJsonOrSse(`${this.config.apiUrl}${path}`, {
        ...options,
        headers: this._headers(options.headers),
      });
      return data;
    } catch (err) {
      if (err.status === 401) {
        throw new Error(
          `Cherry Studio API returned 401 Unauthorized on ${path}. ` +
            `Set CHERRY_API_KEY in mcp_config.json (matching Cherry Studio Settings -> API Server -> API Key).`
        );
      }
      throw err;
    }
  }

  launch() {
    if (!this.config.exe || !existsSync(this.config.exe)) {
      throw new Error(
        `Cherry Studio executable not found. Set CHERRY_EXE env var to your Cherry Studio binary path.`
      );
    }
    const pid = spawnDetached(this.config.exe);
    return { provider: this.id, launched: true, exe: this.config.exe, pid };
  }

  async status() {
    try {
      const health = await this._request("/health", { method: "GET", timeoutMs: HEALTH_TIMEOUT_MS });
      let models = [];
      try {
        models = await this.listModels();
      } catch {
        // ignore secondary failure
      }
      return {
        available: true,
        apiUrl: this.config.apiUrl,
        version: health.version || null,
        status: health.status || "ok",
        defaultModel: this.prefs.defaultModel || this.config.defaultModel || models[0]?.id || null,
        modelCount: models.length,
        apiKeyConfigured: Boolean(this._apiKey()),
        activeSessions: Object.keys(this.sessions).length,
      };
    } catch (err) {
      return {
        available: false,
        apiUrl: this.config.apiUrl,
        exe: this.config.exe || null,
        error: err.message,
        hint: "Ensure Cherry Studio is running and Settings -> API Server is enabled.",
      };
    }
  }

  async listModels() {
    const res = await this._request("/v1/models", { method: "GET" });
    const configuredDefault = this.prefs.defaultModel || this.config.defaultModel || null;
    return (res?.data || []).map((m, idx) => {
      const id = m.id || "";
      const colonIdx = id.indexOf(":");
      const shortName = colonIdx >= 0 ? id.slice(colonIdx + 1) : id;
      return {
        id,
        shortName,
        ownedBy: m.owned_by || null,
        isDefault: configuredDefault ? id === configuredDefault : idx === 0,
      };
    });
  }

  async resolveModel(requestedModel) {
    const models = await this.listModels();
    if (models.length === 0) {
      throw new Error("Cherry Studio returned 0 models from /v1/models.");
    }

    const query = requestedModel || this.prefs.defaultModel || this.config.defaultModel;
    if (!query) return models[0].id;

    const exact = models.find((m) => m.id === query);
    if (exact) return exact.id;

    const lower = query.toLowerCase();
    const byShort = models.find((m) => m.shortName.toLowerCase() === lower);
    if (byShort) return byShort.id;

    const bySub = models.find(
      (m) => m.id.toLowerCase().includes(lower) || m.shortName.toLowerCase().includes(lower)
    );
    if (bySub) return bySub.id;

    if (query.includes(":")) return query;

    throw new Error(
      `Model "${query}" not found in Cherry Studio. Available models:\n` +
        models.map((m) => `- ${m.shortName} (${m.id})`).join("\n")
    );
  }

  async setDefaultModel(model) {
    const resolved = await this.resolveModel(model);
    this.prefs.defaultModel = resolved;
    this.prefsStore.write(this.prefs);
    return {
      provider: this.id,
      defaultModel: resolved,
      persistedTo: this.prefsStore.filePath,
      note: "Used automatically by desktop-agent-mcp whenever `model` is omitted for Cherry Studio.",
    };
  }

  async runTask({
    prompt,
    model,
    sessionId,
    systemPrompt,
    temperature,
    maxTokens,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  }) {
    if (signal?.aborted) {
      return { provider: this.id, status: "cancelled", sessionId: sessionId || null, output: "", error: "Task cancelled before execution" };
    }
    const resolvedModel = await this.resolveModel(model);
    const activeSessionId = sessionId || `cherry-${randomUUID().slice(0, 8)}`;

    let session = this.sessions[activeSessionId];
    const isNewSession = !session;
    if (!session) {
      session = {
        id: activeSessionId,
        model: resolvedModel,
        systemPrompt: systemPrompt || null,
        messages: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    } else if (systemPrompt) {
      session.systemPrompt = systemPrompt;
    }

    const messages = [
      ...(session.systemPrompt ? [{ role: "system", content: session.systemPrompt }] : []),
      ...session.messages,
      { role: "user", content: prompt },
    ];

    const body = {
      model: resolvedModel,
      messages,
      stream: false,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    };

    let data;
    try {
      data = await this._request("/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify(body),
        signal,
        timeoutMs,
      });
    } catch (err) {
      if (err?.code === "ETIMEDOUT") {
        return {
          provider: this.id,
          status: "timeout",
          sessionId: activeSessionId,
          model: resolvedModel,
          output: "",
          error: err.message,
        };
      }
      throw err;
    }

    const choice = data?.choices?.[0];
    const assistantMsg = choice?.message?.content ?? "";
    const reasoning = choice?.message?.reasoning_content ?? undefined;

    session.model = resolvedModel;
    session.messages.push({ role: "user", content: prompt });
    session.messages.push({ role: "assistant", content: assistantMsg });
    if (session.messages.length > MAX_SESSION_MESSAGES) {
      session.messages = session.messages.slice(-MAX_SESSION_MESSAGES);
    }
    session.updatedAt = new Date().toISOString();
    // Only register brand-new sessions once the first exchange actually succeeded.
    if (isNewSession) this.sessions[activeSessionId] = session;
    this.sessionStore.write(this.sessions);

    return {
      provider: this.id,
      status: "completed",
      sessionId: activeSessionId,
      model: resolvedModel,
      output: assistantMsg,
      reasoning,
      usage: data?.usage || null,
      historyLength: session.messages.length,
    };
  }

  listSessions() {
    return Object.values(this.sessions)
      .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""))
      .map((s) => ({
        sessionId: s.id,
        model: s.model,
        messageCount: s.messages.length,
        updatedAt: s.updatedAt,
        lastUserPrompt:
          [...s.messages].reverse().find((m) => m.role === "user")?.content?.slice(0, 120) || "",
      }));
  }

  getSession(sessionId) {
    const session = this.sessions[sessionId];
    if (!session) throw new Error(`Cherry Studio session not found: ${sessionId}`);
    return session;
  }

  clearSession(sessionId) {
    if (!this.sessions[sessionId]) return { cleared: false, sessionId };
    delete this.sessions[sessionId];
    this.sessionStore.write(this.sessions);
    return { cleared: true, sessionId };
  }

  async listKnowledgeBases({ limit = 20, offset = 0 } = {}) {
    return this._request(`/v1/knowledge-bases/?limit=${limit}&offset=${offset}`, { method: "GET" });
  }

  async searchKnowledgeBases({ query, knowledgeBaseIds, documentCount = 5 }) {
    return this._request("/v1/knowledge-bases/search", {
      method: "POST",
      body: JSON.stringify({
        query,
        document_count: documentCount,
        ...(knowledgeBaseIds?.length ? { knowledge_base_ids: knowledgeBaseIds } : {}),
      }),
    });
  }

  async listMcps() {
    return this._request("/v1/mcps/", { method: "GET" });
  }

  async getMcpServer(serverId) {
    return this._request(`/v1/mcps/${encodeURIComponent(serverId)}`, { method: "GET" });
  }

  async callMcpProxy(serverId, method, params = {}) {
    return callStreamableMcp({
      url: `${this.config.apiUrl}/v1/mcps/${encodeURIComponent(serverId)}/mcp`,
      token: this._apiKey(),
      method,
      params,
      skipInitialize: true,
    });
  }

  close() {}
}
