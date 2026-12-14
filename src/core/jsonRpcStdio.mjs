import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { guardChildStdio, killProcessTree } from "./process.mjs";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const MAX_STDERR_LINES = 50;

/**
 * Reusable newline-delimited JSON-RPC 2.0 client over child process stdio.
 * Handles request/response correlation, server notifications, server-initiated requests,
 * stderr ring buffering, and automatic cleanup on process exit.
 */
export class JsonRpcStdioClient {
  constructor({ spawnSpec, onNotification, onServerRequest, onExit }) {
    this.spawnSpec = spawnSpec;
    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.onExit = onExit;

    this.proc = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrTail = [];
  }

  get isRunning() {
    return Boolean(
      this.proc && !this.proc.killed && this.proc.exitCode === null && this.proc.signalCode === null
    );
  }

  start() {
    this.close();

    const { command, args = [], shell = false, env, cwd } = this.spawnSpec();
    const proc = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell,
      windowsHide: true,
      env: env || { ...process.env },
    });

    this.proc = proc;
    this.stderrTail = [];
    // Child may die before we finish writing (EPIPE); never let that crash the MCP server.
    guardChildStdio(proc, (err) => {
      if (this.proc === proc) this._rejectAllPending(err);
    });

    proc.stderr?.on("data", (chunk) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > MAX_STDERR_LINES) this.stderrTail.shift();
      }
    });

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      this._dispatch(msg);
    });

    proc.on("exit", (code, signal) => {
      // Ignore exit events from a previous process that was replaced via close()/start().
      if (this.proc !== proc) return;
      const tail = this.stderrTail.slice(-5).join(" | ");
      const err = new Error(
        `JSON-RPC process exited (code=${code}, signal=${signal})${tail ? `: ${tail}` : ""}`
      );
      this._rejectAllPending(err);
      this.proc = null;
      this.rl = null;
      this.onExit?.({ code, signal, error: err });
    });

    proc.on("error", (err) => {
      if (this.proc !== proc) return;
      // Spawn failure (e.g. ENOENT): `exit` may never fire, so mark the client as stopped.
      this._rejectAllPending(err);
      this.proc = null;
      this.rl = null;
      this.onExit?.({ code: null, signal: null, error: err });
    });
  }

  send(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("JSON-RPC stdio process is not running");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  notify(method, params = {}) {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`JSON-RPC timeout (${timeoutMs}ms) on method: ${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  respond(id, result) {
    this.send({ jsonrpc: "2.0", id, result });
  }

  respondError(id, code, message, data) {
    this.send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  }

  _dispatch(msg) {
    // 1. Response to an outgoing client request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          `JSON-RPC error on ${entry.method}: [${msg.error.code}] ${msg.error.message}`
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Incoming server-initiated request
    if (msg.id !== undefined && msg.method !== undefined) {
      if (this.onServerRequest) {
        Promise.resolve(this.onServerRequest(msg.method, msg.params || {}))
          .then((result) => this.respond(msg.id, result))
          .catch((err) => this.respondError(msg.id, err?.code || -32603, err?.message || String(err)));
      } else {
        this.respondError(msg.id, -32601, `Unhandled server request: ${msg.method}`);
      }
      return;
    }

    // 3. Incoming server notification
    if (msg.method !== undefined) {
      this.onNotification?.(msg.method, msg.params || {});
    }
  }

  _rejectAllPending(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  close() {
    this._rejectAllPending(new Error("JSON-RPC stdio client closed"));
    if (this.rl) {
      try {
        this.rl.close();
      } catch {}
      this.rl = null;
    }
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      try {
        proc.stdin?.end();
      } catch {}
      killProcessTree(proc);
    }
  }
}
