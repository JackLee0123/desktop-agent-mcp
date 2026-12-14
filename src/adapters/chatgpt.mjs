import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { inspectCdpEndpoint, withCdpSession } from "../core/cdpClient.mjs";
import { spawnDetached } from "../core/discovery.mjs";
import { JsonFileStore } from "../core/store.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 180_000;
const POLL_INTERVAL_MS = 450;
const AUTO_LAUNCH_WAIT_MS = 15_000;
const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalize a ChatGPT model name or slug for resilient cross-matching
 * (e.g. `gpt-6-2-thinking`, `gpt-6.2`, `GPT-6.2` -> `gpt62`).
 */
export function normalizeModelKey(value) {
  return String(value || "")
    .split(/\r?\n/)[0]
    .trim()
    .toLowerCase()
    .replace(/-(instant|thinking|mini|t-mini|wm|sol|luna|terra|astra)$/g, "")
    .replace(/[^a-z0-9]+/g, "");
}

/**
 * Match a requested model name/slug against a list of desktop picker models or backend models.
 */
export function matchChatGptModel(query, candidates) {
  if (!query || !Array.isArray(candidates) || candidates.length === 0) return null;
  const raw = query.trim();
  const lower = raw.toLowerCase();
  const norm = normalizeModelKey(raw);

  // 1. Exact id or label match
  const exact = candidates.find(
    (m) =>
      (m.id && m.id.toLowerCase() === lower) ||
      (m.label && m.label.toLowerCase() === lower) ||
      (m.displayName && m.displayName.toLowerCase() === lower)
  );
  if (exact) return exact;

  // 2. Normalized key match (e.g. `gpt-6-2` <-> `GPT-6.2`)
  if (norm) {
    const byNorm = candidates.find(
      (m) =>
        normalizeModelKey(m.id) === norm ||
        normalizeModelKey(m.label) === norm ||
        normalizeModelKey(m.displayName) === norm
    );
    if (byNorm) return byNorm;
  }

  // 3. Prefix/substring match
  const bySub = candidates.find((m) => {
    const hay = `${m.id || ""} ${m.label || ""} ${m.displayName || ""}`.toLowerCase();
    return hay.includes(lower);
  });
  if (bySub) return bySub;

  // 4. Normalized prefix match (e.g. `gpt-6-2-thinking` -> UI picker `GPT-6.2`)
  if (norm) {
    const byNormPrefix = candidates.find((m) => {
      const mNorm = normalizeModelKey(m.label || m.displayName || m.id);
      return mNorm && (norm.startsWith(mNorm) || mNorm.startsWith(norm));
    });
    if (byNormPrefix) return byNormPrefix;
  }

  return null;
}

/**
 * Walk a ChatGPT `/backend-api/conversation/<id>` mapping tree from `current_node`
 * back to root and return the ordered visible conversation turns.
 */
export function extractConversationMessages(rawConversation) {
  const mapping = rawConversation?.mapping;
  if (!mapping || typeof mapping !== "object") return [];

  const chain = [];
  const visited = new Set();
  let nodeId = rawConversation.current_node;

  if (nodeId && mapping[nodeId]) {
    while (nodeId && mapping[nodeId] && !visited.has(nodeId)) {
      visited.add(nodeId);
      chain.push(mapping[nodeId]);
      nodeId = mapping[nodeId].parent;
    }
    chain.reverse();
  } else {
    chain.push(...Object.values(mapping));
  }

  const messages = [];
  for (const node of chain) {
    const msg = node?.message;
    if (!msg) continue;
    const role = msg.author?.role;
    if (role !== "user" && role !== "assistant") continue;
    const contentType = msg.content?.content_type;
    if (contentType === "reasoning_recap" || contentType === "thoughts") continue;

    const parts = Array.isArray(msg.content?.parts) ? msg.content.parts : [];
    const text = parts
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object" && typeof p.text === "string") return p.text;
        return "";
      })
      .join("\n")
      .trim();

    if (!text) continue;

    messages.push({
      id: msg.id || node.id || null,
      role,
      content: text,
      modelSlug: msg.metadata?.model_slug || null,
      createTime: msg.create_time || null,
      status: msg.status || null,
    });
  }

  return messages;
}

/**
 * Default OS check for whether ChatGPT Desktop is currently running.
 */
function defaultIsChatGptProcessRunning() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist.exe", ["/FI", "IMAGENAME eq ChatGPT.exe", "/NH"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
        windowsHide: true,
      });
      return /ChatGPT\.exe/i.test(out);
    }
    if (process.platform === "darwin") {
      execFileSync("pgrep", ["-x", "ChatGPT"], {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 2000,
      });
      return true;
    }
  } catch {
    // process not found or command unavailable
  }
  return false;
}

/**
 * Adapter for the official ChatGPT Desktop app (`chatgpt-desktop.exe` / `ChatGPT.exe` / `ChatGPT.app`).
 * Connects over local Chrome DevTools Protocol (CDP, default `http://127.0.0.1:9229`) to:
 * 1) Drive the live ChatGPT Desktop Electron UI (mode switching, model picker, ProseMirror composer, stop/cancel)
 * 2) Query authenticated ChatGPT Desktop webview APIs (`/api/auth/session`, `/backend-api/models`, `/backend-api/conversations`)
 *    using the user's already signed-in desktop session (never exporting tokens).
 */
export class ChatGPTDesktopAdapter {
  constructor(config, deps = {}) {
    this.id = "chatgpt";
    this.displayName = "ChatGPT Desktop";
    this.config = config.chatgpt;
    this.prefsStore = new JsonFileStore(join(config.storeDir, "chatgpt-preferences.json"), {});
    this.prefs = this.prefsStore.read();

    this._inspectCdp = deps.inspectCdp || inspectCdpEndpoint;
    this._withSession = deps.withSession || withCdpSession;
    this._isProcessRunning = deps.isProcessRunning || defaultIsChatGptProcessRunning;
    this._spawnDetached = deps.spawnDetached || spawnDetached;
    this._openDeepLink = deps.openDeepLink || ((url) => this._defaultOpenDeepLink(url));

    /** Serialize UI tasks so concurrent delegations do not clobber the single desktop composer. */
    this._taskQueue = Promise.resolve();
  }

  _enqueue(fn) {
    const run = this._taskQueue.then(fn, fn);
    this._taskQueue = run.catch(() => {});
    return run;
  }

  async _defaultOpenDeepLink(url) {
    if (!this.config.exe || !existsSync(this.config.exe)) {
      throw new Error(
        `ChatGPT Desktop executable not found for deep-link navigation. Set CHATGPT_EXE environment variable.`
      );
    }
    await execFileAsync(this.config.exe, ["--app-uri-handler", "--single-argument", url], {
      timeout: 8000,
      windowsHide: true,
    });
  }

  async _probeCdp(timeoutMs = 2500) {
    try {
      const { version, targets } = await this._inspectCdp(this.config.cdpUrl, timeoutMs);
      const mainPage =
        targets.find(
          (t) => t.type === "page" && t.webSocketDebuggerUrl && /^app:\/\//i.test(t.url || "")
        ) ||
        targets.find(
          (t) =>
            t.type === "page" &&
            t.webSocketDebuggerUrl &&
            /chatgpt/i.test(`${t.title || ""} ${t.url || ""}`)
        ) ||
        targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ||
        null;

      const authWebview =
        targets.find(
          (t) =>
            t.type === "webview" &&
            t.webSocketDebuggerUrl &&
            /chatgpt\.com/i.test(t.url || "")
        ) ||
        targets.find(
          (t) => t.webSocketDebuggerUrl && /chatgpt\.com/i.test(t.url || "")
        ) ||
        null;

      return { connected: true, version, targets, mainPage, authWebview };
    } catch (err) {
      return { connected: false, error: err?.message || String(err) };
    }
  }

  async _ensureConnected({ autoLaunch = true } = {}) {
    let probe = await this._probeCdp();
    if (probe.connected && probe.mainPage) return probe;

    const running = this._isProcessRunning();
    if (running) {
      throw new Error(
        `ChatGPT Desktop is already running, but CDP (${this.config.cdpUrl}) is not listening. ` +
          `Quit ChatGPT Desktop completely and relaunch it via \`desktop_agent_launch(target="chatgpt")\` ` +
          `or start it with \`--remote-debugging-port=${this.config.cdpPort}\`.`
      );
    }

    if (!autoLaunch) {
      throw new Error(
        `ChatGPT Desktop is not connected on ${this.config.cdpUrl}. ` +
          `Launch it via \`desktop_agent_launch(target="chatgpt")\`.`
      );
    }

    if (!this.config.exe || !existsSync(this.config.exe)) {
      throw new Error(
        `ChatGPT Desktop executable not found. Install ChatGPT Desktop or set CHATGPT_EXE env var.`
      );
    }

    this._spawnDetached(this.config.exe, [`--remote-debugging-port=${this.config.cdpPort}`]);

    const deadline = Date.now() + AUTO_LAUNCH_WAIT_MS;
    while (Date.now() < deadline) {
      await sleep(750);
      probe = await this._probeCdp(2000);
      if (probe.connected && probe.mainPage) {
        // Give React shell a moment to hydrate on fresh launch
        await sleep(1200);
        return probe;
      }
    }

    throw new Error(
      `Launched ChatGPT Desktop (${this.config.exe}) with --remote-debugging-port=${this.config.cdpPort}, ` +
        `but CDP did not become ready within ${AUTO_LAUNCH_WAIT_MS}ms.`
    );
  }

  /**
   * Execute an authenticated fetch inside ChatGPT Desktop's `chatgpt.com` webview.
   * Access token never leaves the webview context.
   */
  async _webviewApi(authWebview, path, { method = "GET", body } = {}) {
    if (!authWebview?.webSocketDebuggerUrl) {
      throw new Error(
        "ChatGPT Desktop authenticated webview target not found. Ensure you are signed in to ChatGPT Desktop."
      );
    }
    return this._withSession(authWebview.webSocketDebuggerUrl, async (session) => {
      const expr = `(async () => {
        const sessRes = await fetch("/api/auth/session", { credentials: "include" });
        if (!sessRes.ok) return { ok: false, status: sessRes.status, error: "Session endpoint returned HTTP " + sessRes.status };
        const sess = await sessRes.json();
        if (!sess?.accessToken) return { ok: false, status: 401, error: "Not signed in to ChatGPT Desktop" };
        const init = {
          method: ${JSON.stringify(method)},
          credentials: "include",
          headers: {
            "Authorization": "Bearer " + sess.accessToken,
            ${body !== undefined ? '"Content-Type": "application/json",' : ""}
          },
          ${body !== undefined ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""}
        };
        const res = await fetch(${JSON.stringify(path)}, init);
        const text = await res.text();
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        return { ok: res.ok, status: res.status, data };
      })()`;

      const res = await session.eval(expr, { timeoutMs: 20_000 });
      if (!res?.ok) {
        throw new Error(
          res?.error || `ChatGPT Desktop backend API ${path} returned HTTP ${res?.status ?? "unknown"}`
        );
      }
      return res.data;
    });
  }

  async _getAuthSessionSummary(authWebview) {
    if (!authWebview?.webSocketDebuggerUrl) {
      return { authenticated: false, reason: "No chatgpt.com webview target found" };
    }
    try {
      return await this._withSession(authWebview.webSocketDebuggerUrl, async (session) => {
        return session.eval(
          `(async () => {
            const r = await fetch("/api/auth/session", { credentials: "include" });
            if (!r.ok) return { authenticated: false, status: r.status };
            const s = await r.json();
            return {
              authenticated: Boolean(s?.accessToken),
              planType: s?.account?.planType || null,
              expires: s?.expires || null,
            };
          })()`,
          { timeoutMs: 10_000 }
        );
      });
    } catch (err) {
      return { authenticated: false, error: err.message };
    }
  }

  async _inspectMainWindow(session) {
    return session.eval(`(() => {
      const modeBtn =
        Array.from(document.querySelectorAll("button")).find((b) =>
          /切换模式|Switch mode/i.test(b.getAttribute("aria-label") || "")
        ) ||
        Array.from(document.querySelectorAll("button")).find(
          (b) => b.getAttribute("aria-haspopup") === "menu" && /^(ChatGPT|Codex)$/i.test((b.innerText || "").trim())
        );

      const modeText = (modeBtn?.innerText || modeBtn?.getAttribute("aria-label") || "").trim();
      let mode = "unknown";
      if (/chatgpt/i.test(modeText) && !/当前模式[:：]\s*codex|mode[:：]\s*codex/i.test(modeText)) {
        mode = "chatgpt";
      } else if (/codex/i.test(modeText)) {
        mode = "codex";
      } else if (document.querySelector('div.ProseMirror[aria-label*="ChatGPT"]')) {
        mode = "chatgpt";
      }

      const modelBtn =
        document.querySelector('button[aria-label*="ChatGPT 模型"]') ||
        document.querySelector('button[aria-label*="ChatGPT model"]') ||
        Array.from(document.querySelectorAll("button")).find((b) =>
          /选择.*模型|select.*model/i.test(b.getAttribute("aria-label") || "")
        );

      const composer = document.querySelector('div.ProseMirror[contenteditable="true"]');
      return {
        title: document.title || "",
        mode,
        hasComposer: Boolean(composer),
        modelButtonText: modelBtn ? (modelBtn.innerText || "").trim() : null,
      };
    })()`);
  }

  async _ensureModeInSession(session, targetMode) {
    const desired = targetMode.toLowerCase();
    if (desired !== "chatgpt" && desired !== "codex") {
      throw new Error(`Invalid ChatGPT Desktop mode "${targetMode}". Expected "chatgpt" or "codex".`);
    }

    const before = await this._inspectMainWindow(session);
    if (before.mode === desired) {
      return { mode: desired, switched: false };
    }

    const btnRect = await session.eval(`(() => {
      const b =
        Array.from(document.querySelectorAll("button")).find((el) =>
          /切换模式|Switch mode/i.test(el.getAttribute("aria-label") || "")
        ) ||
        Array.from(document.querySelectorAll("button")).find(
          (el) => el.getAttribute("aria-haspopup") === "menu" && /^(ChatGPT|Codex)$/i.test((el.innerText || "").trim())
        );
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);

    if (!btnRect) {
      throw new Error("Could not locate the ChatGPT/Codex mode switcher button in ChatGPT Desktop.");
    }

    await session.click(btnRect.x, btnRect.y);
    await sleep(450);

    const itemRect = await session.eval(`(() => {
      const target = ${JSON.stringify(desired)};
      const items = Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"]'));
      const hit = items.find((el) => {
        const firstLine = (el.innerText || "").trim().split(/\\r?\\n/)[0].trim().toLowerCase();
        return firstLine === target;
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);

    if (!itemRect) {
      await session.pressKey("Escape", "Escape", 27);
      throw new Error(`Mode menu item "${targetMode}" not found in ChatGPT Desktop.`);
    }

    await session.click(itemRect.x, itemRect.y);
    await sleep(900);

    const after = await this._inspectMainWindow(session);
    return { mode: after.mode, switched: true };
  }

  async _readUiModelPicker(session, { selectModel = null } = {}) {
    const btnRect = await session.eval(`(() => {
      const b =
        document.querySelector('button[aria-label*="ChatGPT 模型"]') ||
        document.querySelector('button[aria-label*="ChatGPT model"]') ||
        Array.from(document.querySelectorAll("button")).find((el) =>
          /选择.*模型|select.*model/i.test(el.getAttribute("aria-label") || "")
        );
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);

    if (!btnRect) {
      return { items: [], selected: null, matched: null };
    }

    await session.click(btnRect.x, btnRect.y);
    await sleep(450);

    const items = await session.eval(`(() => {
      return Array.from(document.querySelectorAll('[role="menuitemradio"]'))
        .map((el) => {
          const raw = (el.innerText || "").trim();
          const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
          const r = el.getBoundingClientRect();
          return {
            label: lines[0] || "",
            note: lines.slice(1).join(" ") || "",
            selected: el.getAttribute("aria-checked") === "true",
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
          };
        })
        .filter((x) => x.label);
    })()`);

    let matched = null;
    if (selectModel && items.length > 0) {
      matched = matchChatGptModel(selectModel, items);
      if (matched) {
        await session.click(matched.x, matched.y);
        await sleep(400);
        return {
          items: items.map(({ label, note, selected }) => ({
            label,
            note,
            selected: label === matched.label,
          })),
          selected: matched.label,
          matched: matched.label,
        };
      }
    }

    // Close menu without changing selection
    await session.pressKey("Escape", "Escape", 27);
    await sleep(200);

    return {
      items: items.map(({ label, note, selected }) => ({ label, note, selected })),
      selected: items.find((i) => i.selected)?.label || null,
      matched: null,
    };
  }

  launch() {
    if (!this.config.exe || !existsSync(this.config.exe)) {
      throw new Error(
        `ChatGPT Desktop executable not found. Install ChatGPT Desktop or set CHATGPT_EXE env var.`
      );
    }

    const running = this._isProcessRunning();
    if (running) {
      return {
        provider: this.id,
        launched: false,
        alreadyRunning: true,
        exe: this.config.exe,
        cdpUrl: this.config.cdpUrl,
        hint:
          `ChatGPT Desktop is already running. If \`desktop_agents_status\` reports CDP unavailable, ` +
          `quit ChatGPT Desktop and call \`desktop_agent_launch(target="chatgpt")\` again so it launches with ` +
          `\`--remote-debugging-port=${this.config.cdpPort}\`.`,
      };
    }

    const pid = this._spawnDetached(this.config.exe, [
      `--remote-debugging-port=${this.config.cdpPort}`,
    ]);
    return {
      provider: this.id,
      launched: true,
      exe: this.config.exe,
      cdpUrl: this.config.cdpUrl,
      cdpPort: this.config.cdpPort,
      pid,
    };
  }

  async status() {
    const installed = Boolean(this.config.exe && existsSync(this.config.exe));
    const probe = await this._probeCdp(2500);

    if (!probe.connected || !probe.mainPage) {
      const running = this._isProcessRunning();
      return {
        available: false,
        installed,
        exe: this.config.exe || null,
        cdpUrl: this.config.cdpUrl,
        processRunning: running,
        error: probe.error || "ChatGPT Desktop CDP endpoint is not reachable",
        hint: running
          ? `ChatGPT Desktop is running without remote debugging. Quit it and relaunch via desktop_agent_launch(target="chatgpt") or with --remote-debugging-port=${this.config.cdpPort}.`
          : `ChatGPT Desktop is not running. Launch it via desktop_agent_launch(target="chatgpt") (it will start with --remote-debugging-port=${this.config.cdpPort}).`,
      };
    }

    let windowInfo = { title: probe.mainPage.title || "", mode: "unknown", hasComposer: false };
    try {
      windowInfo = await this._withSession(probe.mainPage.webSocketDebuggerUrl, (s) =>
        this._inspectMainWindow(s)
      );
    } catch {
      // keep fallback windowInfo
    }

    const auth = await this._getAuthSessionSummary(probe.authWebview);
    let modelCount = 0;
    if (auth.authenticated) {
      try {
        const res = await this._webviewApi(probe.authWebview, "/backend-api/models");
        modelCount = (res?.models || []).filter((m) => !(m.tags || []).includes("hidden")).length;
      } catch {
        // ignore secondary failure
      }
    }

    return {
      available: true,
      transport: `ChatGPT Desktop CDP (${this.config.cdpUrl})`,
      browser: probe.version?.Browser || null,
      exe: this.config.exe || null,
      mode: windowInfo.mode,
      windowTitle: windowInfo.title,
      authenticated: Boolean(auth.authenticated),
      planType: auth.planType || null,
      defaultModel: this.prefs.defaultModel || this.config.defaultModel || null,
      modelCount,
    };
  }

  async listModels({ includeHidden = false } = {}) {
    const probe = await this._ensureConnected();
    const configuredDefault = this.prefs.defaultModel || this.config.defaultModel || null;

    let uiPicker = { items: [], selected: null };
    try {
      uiPicker = await this._enqueue(() =>
        this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
          const win = await this._inspectMainWindow(session);
          if (win.mode !== "chatgpt") {
            return { items: [], selected: null };
          }
          return this._readUiModelPicker(session);
        })
      );
    } catch {
      // UI picker unavailable (e.g. currently in Codex mode or collapsed)
    }

    const backendModels = [];
    if (probe.authWebview) {
      try {
        const res = await this._webviewApi(probe.authWebview, "/backend-api/models");
        for (const m of res?.models || []) {
          const tags = Array.isArray(m.tags) ? m.tags : [];
          if (!includeHidden && tags.includes("hidden")) continue;
          backendModels.push({
            id: m.slug,
            displayName: m.title || m.slug,
            description: m.description || "",
            maxTokens: m.max_tokens || null,
            inDesktopPicker: Boolean(matchChatGptModel(m.slug, uiPicker.items)),
            isDefault: false,
          });
        }
      } catch {
        // fall back to UI picker models only
      }
    }

    // Build combined result: Desktop UI picker entries first (directly selectable), then backend models
    const results = [];
    const seenIds = new Set();

    for (const item of uiPicker.items) {
      const matchedBackend = matchChatGptModel(item.label, backendModels);
      const id = matchedBackend?.id || item.label;
      seenIds.add(id);
      results.push({
        id,
        displayName: item.label,
        description: item.note || matchedBackend?.description || "",
        maxTokens: matchedBackend?.maxTokens || null,
        inDesktopPicker: true,
        isActiveInDesktop: item.selected,
        isDefault: configuredDefault
          ? normalizeModelKey(configuredDefault) === normalizeModelKey(item.label) ||
            configuredDefault.toLowerCase() === id.toLowerCase()
          : item.selected,
      });
    }

    for (const m of backendModels) {
      if (seenIds.has(m.id)) continue;
      seenIds.add(m.id);
      results.push({
        ...m,
        inDesktopPicker: false,
        isActiveInDesktop: false,
        isDefault: configuredDefault ? m.id.toLowerCase() === configuredDefault.toLowerCase() : false,
      });
    }

    return results;
  }

  async setDefaultModel(model) {
    if (!model || !String(model).trim()) {
      throw new Error("`model` is required.");
    }

    let resolvedLabel = model.trim();
    let appliedToDesktop = false;

    const probe = await this._probeCdp(2500);
    if (probe.connected && probe.mainPage) {
      const pickerRes = await this._enqueue(() =>
        this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
          await this._ensureModeInSession(session, "chatgpt");
          return this._readUiModelPicker(session, { selectModel: model });
        })
      );

      if (pickerRes.matched) {
        resolvedLabel = pickerRes.matched;
        appliedToDesktop = true;
      } else if (pickerRes.items.length > 0) {
        throw new Error(
          `Model "${model}" not found in ChatGPT Desktop picker. Selectable desktop models: ` +
            pickerRes.items.map((i) => i.label).join(", ")
        );
      }
    }

    this.prefs.defaultModel = resolvedLabel;
    this.prefsStore.write(this.prefs);

    return {
      provider: this.id,
      defaultModel: resolvedLabel,
      appliedToDesktop,
      persistedTo: this.prefsStore.filePath,
    };
  }

  async switchMode(mode) {
    const probe = await this._ensureConnected();
    return this._enqueue(() =>
      this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
        const res = await this._ensureModeInSession(session, mode);
        return { provider: this.id, ...res };
      })
    );
  }

  async listConversations({ limit = 20, offset = 0 } = {}) {
    const probe = await this._ensureConnected();
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const data = await this._webviewApi(
      probe.authWebview,
      `/backend-api/conversations?offset=${safeOffset}&limit=${safeLimit}&order=updated`
    );

    return {
      total: data?.total ?? (data?.items?.length || 0),
      offset: safeOffset,
      limit: safeLimit,
      items: (data?.items || []).map((c) => ({
        id: c.id,
        title: (c.title || "(untitled)").trim(),
        createTime: c.create_time || null,
        updateTime: c.update_time || null,
        isArchived: Boolean(c.is_archived),
      })),
    };
  }

  async readConversation(conversationId) {
    if (!conversationId || !SAFE_CONVERSATION_ID_RE.test(conversationId)) {
      throw new Error(`Invalid ChatGPT conversationId: "${conversationId}"`);
    }
    const probe = await this._ensureConnected();
    const raw = await this._webviewApi(
      probe.authWebview,
      `/backend-api/conversation/${encodeURIComponent(conversationId)}`
    );
    return {
      id: conversationId,
      title: (raw?.title || "").trim(),
      defaultModelSlug: raw?.default_model_slug || null,
      createTime: raw?.create_time || null,
      updateTime: raw?.update_time || null,
      messages: extractConversationMessages(raw),
    };
  }

  async openConversation(conversationId) {
    if (conversationId && !SAFE_CONVERSATION_ID_RE.test(conversationId)) {
      throw new Error(`Invalid ChatGPT conversationId: "${conversationId}"`);
    }
    const probe = await this._ensureConnected();

    // Serialize with delegate_task so we never navigate away from an in-flight generation.
    return this._enqueue(async () => {
      if (!conversationId) {
        await this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
          await this._ensureModeInSession(session, "chatgpt");
          await this._clickNewChat(session);
        });
        return { provider: this.id, opened: "new_chat", conversationId: null };
      }

      await this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
        await this._ensureModeInSession(session, "chatgpt");
      });
      await this._openDeepLink(`https://chatgpt.com/c/${conversationId}`);
      await sleep(1800);

      return { provider: this.id, opened: "conversation", conversationId };
    });
  }

  async _clickNewChat(session) {
    const clicked = await session.eval(`(() => {
      const btn = Array.from(document.querySelectorAll("button")).find((b) => {
        const t = (b.innerText || "").trim();
        const aria = (b.getAttribute("aria-label") || "").trim();
        return t === "新聊天" || /^new chat$/i.test(t) || /^new chat$/i.test(aria) || aria === "新聊天";
      });
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (clicked) {
      await sleep(700);
    }
    return clicked;
  }

  async _resolveServerConversation(authWebview, messageId, fallbackTitle) {
    if (!authWebview) return null;
    try {
      const list = await this._webviewApi(
        authWebview,
        "/backend-api/conversations?offset=0&limit=5&order=updated"
      );
      const items = list?.items || [];
      for (const item of items.slice(0, 3)) {
        try {
          const detail = await this._webviewApi(
            authWebview,
            `/backend-api/conversation/${encodeURIComponent(item.id)}`
          );
          const messages = extractConversationMessages(detail);
          const matchedMsg = messageId
            ? messages.find((m) => m.id === messageId)
            : messages[messages.length - 1];
          if (
            matchedMsg ||
            (fallbackTitle && (item.title || "").trim() === fallbackTitle.trim())
          ) {
            const finalAssistant =
              matchedMsg || [...messages].reverse().find((m) => m.role === "assistant");
            return {
              conversationId: item.id,
              title: (detail?.title || item.title || "").trim(),
              model: finalAssistant?.modelSlug || detail?.default_model_slug || null,
              output: finalAssistant?.content || null,
            };
          }
        } catch {
          // try next item
        }
      }
    } catch {
      // backend API unavailable; caller uses DOM text
    }
    return null;
  }

  async runTask({
    prompt,
    sessionId,
    model,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    onEvent,
    onProgress,
  }) {
    if (!prompt || !String(prompt).trim()) {
      throw new Error("`prompt` is required.");
    }
    if (sessionId && !SAFE_CONVERSATION_ID_RE.test(sessionId)) {
      throw new Error(`Invalid ChatGPT sessionId/conversationId: "${sessionId}"`);
    }

    return this._enqueue(async () => {
      if (signal?.aborted) {
        return {
          provider: this.id,
          status: "cancelled",
          sessionId: sessionId || null,
          output: "",
          error: "Task cancelled before execution",
        };
      }

      const probe = await this._ensureConnected();
      const requestedModel = model || this.prefs.defaultModel || this.config.defaultModel || null;

      return this._withSession(probe.mainPage.webSocketDebuggerUrl, async (session) => {
        // 1. Ensure ChatGPT mode
        await this._ensureModeInSession(session, "chatgpt");

        // 2. Resume existing conversation or start a fresh chat
        if (sessionId) {
          let alreadyOpen = false;
          if (probe.authWebview) {
            try {
              const targetConv = await this._webviewApi(
                probe.authWebview,
                `/backend-api/conversation/${encodeURIComponent(sessionId)}`
              );
              const targetMsgIds = new Set(
                extractConversationMessages(targetConv)
                  .map((m) => m.id)
                  .filter(Boolean)
              );
              if (targetMsgIds.size > 0) {
                const currentIds =
                  (await session.eval(
                    `Array.from(document.querySelectorAll('[data-response-body]')).map(el => el.getAttribute('data-response-body'))`
                  )) || [];
                alreadyOpen = currentIds.some((id) => targetMsgIds.has(id));
              }
            } catch {
              // proceed with deep-link navigation
            }
          }

          if (!alreadyOpen) {
            await this._clickNewChat(session);
            await this._openDeepLink(`https://chatgpt.com/c/${sessionId}`);
            const loadDeadline = Date.now() + 10_000;
            while (Date.now() < loadDeadline) {
              await sleep(400);
              const hasMsgs = await session.eval(
                `document.querySelectorAll('[data-response-body]').length > 0`
              );
              if (hasMsgs) break;
            }
          }
        } else {
          await this._clickNewChat(session);
        }

        // 3. Apply requested model in desktop model picker if specified
        let activeModel = null;
        if (requestedModel) {
          const picker = await this._readUiModelPicker(session, { selectModel: requestedModel });
          activeModel = picker.matched || picker.selected;
        }

        // 4. Snapshot existing response message IDs before submitting
        const beforeIds = new Set(
          (await session.eval(
            `Array.from(document.querySelectorAll('[data-response-body]')).map(el => el.getAttribute('data-response-body'))`
          )) || []
        );

        // 5. Focus ProseMirror composer, insert prompt text, and submit
        const focused = await session.eval(`(() => {
          const ed = document.querySelector('div.ProseMirror[contenteditable="true"]');
          if (!ed) return false;
          ed.focus();
          return true;
        })()`);
        if (!focused) {
          throw new Error(
            "Could not find the ChatGPT Desktop composer (div.ProseMirror). Ensure ChatGPT Desktop is signed in and in ChatGPT mode."
          );
        }

        await session.insertText(String(prompt));
        await sleep(200);
        await session.pressKey("Enter", "Enter", 13);

        // Fallback: if composer still holds text after 400ms, click Send button
        await sleep(400);
        const composerStillHasText = await session.eval(
          `(document.querySelector('div.ProseMirror[contenteditable="true"]')?.innerText || "").trim().length > 0`
        );
        if (composerStillHasText) {
          await session.eval(`(() => {
            const btn =
              document.querySelector('button[data-testid="send-button"]') ||
              Array.from(document.querySelectorAll("button")).find((b) =>
                /发送|Send/i.test(b.getAttribute("aria-label") || "")
              );
            btn?.click();
          })()`);
        }

        // 6. Poll until assistant response completes, times out, or is aborted
        const startTime = Date.now();
        let lastText = "";
        let lastMessageId = null;
        let lastLocalConvId = null;
        let stablePolls = 0;

        const clickStop = () =>
          session
            .eval(`(() => {
              const stop =
                document.querySelector('button[data-testid="stop-button"]') ||
                Array.from(document.querySelectorAll("button")).find((b) => {
                  const label = (b.getAttribute("aria-label") || "") + " " + (b.innerText || "");
                  if (!/停止|Stop/i.test(label)) return false;
                  const r = b.getBoundingClientRect();
                  return r.width > 0 && r.height > 0;
                });
              stop?.click();
            })()`)
            .catch(() => {});

        while (Date.now() - startTime < timeoutMs) {
          if (signal?.aborted) {
            // Click Stop button in ChatGPT Desktop if still generating
            await clickStop();
            return {
              provider: this.id,
              status: "cancelled",
              sessionId: sessionId || lastLocalConvId || null,
              model: activeModel,
              output: lastText.trim(),
              error: "Task cancelled by caller",
            };
          }

          await sleep(POLL_INTERVAL_MS);

          const snap = await session.eval(`(() => {
            const bodies = Array.from(document.querySelectorAll('[data-response-body]')).map((el) => {
              const md = el.querySelector('[data-markdown-text-style="assistant-message"]');
              const sel = el.querySelector('[data-chatgpt-selection-conversation-id]');
              const turn = el.closest('[data-talvt-turn-state]');
              return {
                id: el.getAttribute('data-response-body') || "",
                text: (md?.innerText ?? el.innerText ?? "").trim(),
                localConversationId: sel?.getAttribute('data-chatgpt-selection-conversation-id') || null,
                turnState: turn?.getAttribute('data-talvt-turn-state') || null,
              };
            });
            const stopVisible = Array.from(document.querySelectorAll("button")).some((b) => {
              const label = (b.getAttribute("aria-label") || "") + " " + (b.innerText || "");
              if (!/停止|Stop/i.test(label)) return false;
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            return {
              bodies,
              stopVisible,
              title: document.title || "",
            };
          })()`);

          const newBodies = (snap?.bodies || []).filter((b) => b.id && !beforeIds.has(b.id));
          const latest = newBodies[newBodies.length - 1] || null;

          if (latest) {
            lastMessageId = latest.id;
            lastLocalConvId = latest.localConversationId || lastLocalConvId;
            if (latest.text && latest.text !== lastText) {
              lastText = latest.text;
              stablePolls = 0;
              onEvent?.({ type: "delta", messageId: latest.id, length: latest.text.length });
              onProgress?.(latest.text);
            } else if (!snap.stopVisible && latest.text) {
              stablePolls++;
            }

            const isComplete =
              !snap.stopVisible &&
              Boolean(latest.text) &&
              (latest.turnState === "complete" || stablePolls >= 2);

            if (isComplete) {
              // Brief pause for backend sync, then enrich with server conversationId & raw markdown
              await sleep(300);
              const synced = await this._resolveServerConversation(
                probe.authWebview,
                lastMessageId,
                snap.title
              );

              return {
                provider: this.id,
                status: "completed",
                sessionId: synced?.conversationId || sessionId || lastLocalConvId || null,
                messageId: lastMessageId,
                title: synced?.title || snap.title || null,
                model: synced?.model || activeModel,
                output: (synced?.output || lastText).trim(),
              };
            }
          }
        }

        // Stop generation so the next queued task does not race a still-streaming answer.
        await clickStop();
        return {
          provider: this.id,
          status: "timeout",
          sessionId: sessionId || lastLocalConvId || null,
          messageId: lastMessageId,
          model: activeModel,
          output: lastText.trim(),
          error: `ChatGPT Desktop task timed out after ${timeoutMs}ms`,
        };
      });
    });
  }

  close() {}
}
