import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { spawnDetached } from "../core/discovery.mjs";
import { callStreamableMcp } from "../core/httpClient.mjs";
import { guardChildStdio, killProcessTree } from "../core/process.mjs";
import { parseDshModelsFromYaml, updateDshDefaultModelYaml } from "./deepseekYaml.mjs";

const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * Dual-mode adapter for DeepSeek Harness Desktop:
 * 1) Headless agent execution via `ELECTRON_RUN_AS_NODE=1` + `--profile headless --json`
 *    (shares `~/.dsh/sessions` with Desktop UI and supports `--patch` per-task model switching)
 * 2) Live Desktop Session MCP bridge via `~/.dsh/state/dsh-session-mcp.json` (Streamable HTTP)
 */
export class DeepSeekHarnessAdapter {
  constructor(config) {
    this.id = "deepseek_harness";
    this.displayName = "DeepSeek Harness";
    this.config = config.deepseekHarness;
  }

  _profilePatchPath(profileName) {
    return join(this.config.home, "profiles", profileName, "cordis.patch.yml");
  }

  _readSessionMcpState() {
    try {
      if (existsSync(this.config.sessionMcpStateFile)) {
        return JSON.parse(readFileSync(this.config.sessionMcpStateFile, "utf8"));
      }
    } catch {
      // ignore unreadable state
    }
    return null;
  }

  _spawnSpec(sessionId, patchFile) {
    const cliArgs = ["--profile", "headless"];
    if (patchFile) cliArgs.push("--patch", patchFile);
    cliArgs.push("--json");
    if (sessionId) cliArgs.push("--session-id", sessionId);
    cliArgs.push("-"); // read prompt cleanly from stdin

    if (
      this.config.exe &&
      this.config.asarPath &&
      this.config.cliScript &&
      existsSync(this.config.exe) &&
      existsSync(this.config.asarPath)
    ) {
      return {
        command: this.config.exe,
        args: ["--expose-internals", this.config.cliScript, ...cliArgs],
        shell: false,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      };
    }

    if (this.config.cliCmd && existsSync(this.config.cliCmd)) {
      return {
        command: this.config.cliCmd,
        args: cliArgs,
        shell: process.platform === "win32",
        env: { ...process.env },
      };
    }

    throw new Error(
      "DeepSeek Harness executable/CLI not found. Set DSH_EXE or DSH_BIN environment variable."
    );
  }

  _resolveModelSpec(model, explicitProvider) {
    if (!model) return null;
    if (model.includes("::")) {
      const idx = model.indexOf("::");
      return { provider: model.slice(0, idx), model: model.slice(idx + 2) };
    }
    if (explicitProvider) {
      return { provider: explicitProvider, model };
    }
    // Look up matching model in configured DSH profiles
    const known = this.listModelsSync();
    const lower = model.toLowerCase();
    const matched =
      known.find((m) => m.id === model) ||
      known.find((m) => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower));
    if (matched) {
      return { provider: matched.provider, model: matched.id };
    }
    return { provider: "magpie", model };
  }

  _writeTempModelPatch(model, explicitProvider) {
    const spec = this._resolveModelSpec(model, explicitProvider);
    if (!spec) return null;
    const dir = join(tmpdir(), "desktop-agent-mcp-dsh");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, `patch-${randomUUID().slice(0, 8)}.yml`);
    const yaml =
      `- id: agent-default-model\n` +
      `  config:\n` +
      `    provider: ${JSON.stringify(spec.provider)}\n` +
      `    model: ${JSON.stringify(spec.model)}\n`;
    writeFileSync(filePath, yaml, "utf8");
    return { filePath, spec };
  }

  launch() {
    if (!this.config.exe || !existsSync(this.config.exe)) {
      throw new Error("DeepSeek Harness executable not found. Set DSH_EXE environment variable.");
    }
    const pid = spawnDetached(this.config.exe);
    return { provider: this.id, launched: true, exe: this.config.exe, pid };
  }

  async _probeSessionMcp() {
    const state = this._readSessionMcpState();
    if (!state?.url) return { running: false, reason: "dsh-session-mcp.json not found" };
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      await callStreamableMcp({
        url: state.url,
        token: state.token,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "desktop-agent-mcp", version: "1.0.0" },
        },
        skipInitialize: true,
        signal: controller.signal,
      });
      clearTimeout(timer);
      return { running: true, url: state.url };
    } catch {
      return {
        running: false,
        url: state.url,
        reason: "Desktop Session MCP not listening (GUI closed; headless CLI remains available)",
      };
    }
  }

  listModelsSync() {
    const seen = new Map();
    let defaultModel = null;

    for (const profile of ["headless", "desktop"]) {
      const p = this._profilePatchPath(profile);
      if (!existsSync(p)) continue;
      try {
        const parsed = parseDshModelsFromYaml(readFileSync(p, "utf8"));
        if (!defaultModel && parsed.defaultModel) defaultModel = parsed.defaultModel;
        for (const m of parsed.models) {
          if (!seen.has(m.qualifiedId)) {
            seen.set(m.qualifiedId, { ...m, profiles: [profile] });
          } else {
            seen.get(m.qualifiedId).profiles.push(profile);
          }
        }
      } catch {
        // ignore malformed yaml
      }
    }

    return Array.from(seen.values()).map((m) => ({
      ...m,
      isDefault: Boolean(
        defaultModel && defaultModel.provider === m.provider && defaultModel.model === m.id
      ),
    }));
  }

  async listModels() {
    return this.listModelsSync();
  }

  async setDefaultModel(model, { modelProvider, profiles = ["headless", "desktop"] } = {}) {
    const spec = this._resolveModelSpec(model, modelProvider);
    if (!spec) throw new Error("`model` is required.");

    const updatedProfiles = [];
    for (const profile of profiles) {
      const patchPath = this._profilePatchPath(profile);
      if (!existsSync(patchPath)) continue;
      const current = readFileSync(patchPath, "utf8");
      const next = updateDshDefaultModelYaml(current, spec.provider, spec.model);
      writeFileSync(patchPath, next, "utf8");
      updatedProfiles.push(profile);
    }

    if (updatedProfiles.length === 0) {
      throw new Error(`No DeepSeek Harness profile files found under ${this.config.home}/profiles.`);
    }

    return {
      provider: this.id,
      modelProvider: spec.provider,
      defaultModel: spec.model,
      qualifiedId: `${spec.provider}::${spec.model}`,
      updatedProfiles,
    };
  }

  async status() {
    const hasExe = Boolean(this.config.exe && existsSync(this.config.exe));
    const hasAsar = Boolean(this.config.asarPath && existsSync(this.config.asarPath));
    const hasCmd = Boolean(this.config.cliCmd && existsSync(this.config.cliCmd));
    const sessionMcp = await this._probeSessionMcp();
    const workspaces = this.listWorkspaces();
    const models = this.listModelsSync();
    const defaultModel = models.find((m) => m.isDefault)?.qualifiedId || null;

    return {
      available: hasExe || hasCmd,
      headlessCliAvailable: (hasExe && hasAsar) || hasCmd,
      defaultModel,
      modelCount: models.length,
      workspaceCount: workspaces.workspaces.length,
      dshHome: this.config.home,
      desktopSessionMcp: sessionMcp,
    };
  }

  listWorkspaces() {
    try {
      if (!existsSync(this.config.workspaceStateFile)) {
        return { defaultWorkspaceId: null, workspaces: [] };
      }
      const raw = JSON.parse(readFileSync(this.config.workspaceStateFile, "utf8"));
      const archived = new Set(raw?.global?.archivedSessionIds || []);
      const wsMap = raw?.tables?.workspaces || {};
      const workspaces = Object.entries(wsMap).map(([id, ws]) => {
        const allSessions = ws.sessionIds || [];
        return {
          id,
          title: ws.title || id,
          path: ws.path || "",
          sessionCount: allSessions.length,
          activeSessions: allSessions.filter((s) => !archived.has(s)).slice(0, 15),
        };
      });
      return { defaultWorkspaceId: raw?.global?.defaultWorkspaceId || null, workspaces };
    } catch (err) {
      return { defaultWorkspaceId: null, workspaces: [], error: err.message };
    }
  }

  async callSessionMcp(method, params = {}) {
    const state = this._readSessionMcpState();
    if (!state?.url) {
      throw new Error("dsh-session-mcp.json not found. Launch DeepSeek Harness Desktop first.");
    }
    return callStreamableMcp({
      url: state.url,
      token: state.token,
      method,
      params,
    });
  }

  async runTask({
    prompt,
    cwd = process.cwd(),
    sessionId,
    model,
    modelProvider,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
    onEvent,
    onProgress,
  }) {
    if (signal?.aborted) {
      return { provider: this.id, status: "cancelled", sessionId: sessionId || null, output: "", error: "Task cancelled before execution" };
    }

    const tempPatch = this._writeTempModelPatch(model, modelProvider);
    let spawnSpec;
    try {
      spawnSpec = this._spawnSpec(sessionId, tempPatch?.filePath);
    } catch (err) {
      if (tempPatch?.filePath) {
        try {
          unlinkSync(tempPatch.filePath);
        } catch {}
      }
      throw err;
    }
    const { command, args, shell, env } = spawnSpec;

    return new Promise((resolve, reject) => {
      const proc = spawn(command, args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        shell,
        windowsHide: true,
        env,
      });
      // EPIPE on stdin (child exits early) must never crash the MCP server.
      guardChildStdio(proc);

      let settled = false;
      let timer = null;
      let detectedSessionId = sessionId || null;
      let lastUsage = null;
      const textChunks = [];
      const finalMessages = [];
      const toolActivity = [];
      const stderrLines = [];
      const plainStdout = [];
      let eventCount = 0;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (tempPatch?.filePath) {
          try {
            unlinkSync(tempPatch.filePath);
          } catch {}
        }
      };

      const killProc = () => killProcessTree(proc);

      const finish = (status, extra = {}) => {
        if (settled) return;
        settled = true;
        cleanup();
        const output =
          finalMessages[finalMessages.length - 1] || textChunks.join("") || plainStdout.join("\n");
        resolve({
          provider: this.id,
          status,
          sessionId: detectedSessionId,
          model: tempPatch ? `${tempPatch.spec.provider}::${tempPatch.spec.model}` : null,
          output: output.trim(),
          toolActivity,
          usage: lastUsage,
          eventCount,
          ...extra,
        });
      };

      const onAbort = () => {
        killProc();
        finish("cancelled", { error: "Task cancelled by caller" });
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        killProc();
        finish("timeout", { error: `DeepSeek Harness timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      proc.stderr?.on("data", (chunk) => {
        for (const line of chunk.toString("utf8").split(/\r?\n/)) {
          if (!line.trim()) continue;
          stderrLines.push(line);
          if (stderrLines.length > 50) stderrLines.shift();
        }
      });

      const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let ev;
        try {
          ev = JSON.parse(trimmed);
        } catch {
          plainStdout.push(trimmed);
          return;
        }

        eventCount++;
        onEvent?.(ev);

        if (ev.type === "session" && typeof ev.sessionId === "string") {
          detectedSessionId = ev.sessionId;
        } else if (ev.type === "status" && ev.usage) {
          lastUsage = ev.usage;
        } else if (ev.type === "final" && typeof ev.text === "string") {
          finalMessages.push(ev.text);
        } else if (ev.type === "text" && typeof ev.text === "string") {
          textChunks.push(ev.text);
          onProgress?.(textChunks.join(""));
        } else if (
          String(ev.type || "").toLowerCase().includes("tool") &&
          (ev.name || ev.toolName)
        ) {
          toolActivity.push({ type: ev.type, tool: ev.name || ev.toolName });
        }
      });

      proc.on("error", (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      });

      proc.on("close", (code) => {
        const hasOutput = finalMessages.length > 0 || textChunks.length > 0 || plainStdout.length > 0;
        const isError = code !== 0 && !hasOutput;
        finish(isError ? "failed" : "completed", {
          exitCode: code,
          ...(isError
            ? { error: stderrLines.slice(-8).join("\n") || `dsh exited with code ${code}` }
            : {}),
        });
      });

      proc.stdin.write(prompt);
      proc.stdin.end();
    });
  }

  close() {}
}
