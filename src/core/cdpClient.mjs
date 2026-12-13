/**
 * Lightweight zero-dependency Chrome DevTools Protocol (CDP) client
 * built on Node.js native `fetch` and `WebSocket` (Node >= 20 / 22+).
 */

const DEFAULT_HTTP_TIMEOUT_MS = 3_000;
const DEFAULT_CDP_TIMEOUT_MS = 15_000;

/**
 * Fetch JSON from a local CDP HTTP endpoint (`/json/version`, `/json/list`, etc.).
 */
export async function fetchCdpJson(url, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) {
      throw new Error(`CDP HTTP ${res.status} on ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve CDP version metadata and open targets from a CDP base URL (e.g. `http://127.0.0.1:9229`).
 */
export async function inspectCdpEndpoint(cdpUrl, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const base = cdpUrl.replace(/\/+$/, "");
  const [version, targets] = await Promise.all([
    fetchCdpJson(`${base}/json/version`, timeoutMs),
    fetchCdpJson(`${base}/json/list`, timeoutMs),
  ]);
  return { version, targets: Array.isArray(targets) ? targets : [] };
}

/**
 * Single CDP WebSocket session to a target (`page`, `webview`, or `browser`).
 */
export class CdpSession {
  constructor(wsUrl, { WebSocketImpl = globalThis.WebSocket } = {}) {
    if (!WebSocketImpl) {
      throw new Error("Global WebSocket is unavailable. Node.js >= 22 is required for CDP connections.");
    }
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: Function, reject: Function, timer: any }>} */
    this.pending = new Map();
    /** @type {Set<Function>} */
    this.eventListeners = new Set();
  }

  async connect(timeoutMs = 5_000) {
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {}
          reject(new Error(`Timed out connecting to CDP target: ${this.wsUrl}`));
        }
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolve(this);
      };

      ws.onerror = (err) => {
        const error = new Error(`CDP WebSocket error: ${err?.message || "connection failed"}`);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        } else {
          this._rejectAll(error);
        }
      };

      ws.onclose = () => {
        this._rejectAll(new Error("CDP WebSocket closed"));
      };

      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString("utf8"));
        } catch {
          return;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        } else if (msg.method) {
          for (const listener of this.eventListeners) {
            try {
              listener(msg.method, msg.params || {});
            } catch {
              // ignore listener errors
            }
          }
        }
      };
    });
  }

  _rejectAll(err) {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  send(method, params = {}, timeoutMs = DEFAULT_CDP_TIMEOUT_MS) {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error("CDP session is not open."));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP method "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async eval(expression, { awaitPromise = true, timeoutMs = DEFAULT_CDP_TIMEOUT_MS } = {}) {
    const res = await this.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise },
      timeoutMs
    );
    if (res?.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`CDP evaluation failed: ${desc}`);
    }
    return res?.result?.value;
  }

  async click(x, y) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
  }

  async insertText(text) {
    await this.send("Input.insertText", { text });
  }

  async pressKey(key, code, windowsVirtualKeyCode) {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode,
    });
  }

  close() {
    this._rejectAll(new Error("CDP session closed by caller"));
    this.eventListeners.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }
}

/**
 * Convenience helper: open a CDP session, run `fn(session)`, and always close cleanly.
 */
export async function withCdpSession(wsUrl, fn, options = {}) {
  const session = new CdpSession(wsUrl, options);
  await session.connect(options.connectTimeoutMs);
  try {
    return await fn(session);
  } finally {
    session.close();
  }
}
