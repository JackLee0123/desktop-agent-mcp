import { randomUUID } from "node:crypto";

export const DEFAULT_HTTP_TIMEOUT_MS = 30_000;
export const MCP_PROTOCOL_VERSION = "2025-03-26";

/**
 * Combine an optional caller signal with a timeout so no HTTP request can hang forever.
 */
export function withTimeoutSignal(signal, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return signal;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/**
 * Parse a `text/event-stream` response body into an array of parsed JSON payloads.
 */
export function parseSseEvents(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      events.push(JSON.parse(payload));
    } catch {
      events.push({ raw: payload });
    }
  }
  return events;
}

/**
 * Execute an HTTP request and decode either JSON or Streamable HTTP SSE responses.
 */
export async function fetchJsonOrSse(url, options = {}) {
  const { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, ...fetchOptions } = options;
  const signal = withTimeoutSignal(fetchOptions.signal, timeoutMs);
  let res;
  let text;
  try {
    res = await fetch(url, { ...fetchOptions, signal });
    text = await res.text();
  } catch (err) {
    if (err?.name === "TimeoutError") {
      const timeoutErr = new Error(`HTTP request to ${url} timed out after ${timeoutMs}ms`);
      timeoutErr.code = "ETIMEDOUT";
      throw timeoutErr;
    }
    throw err;
  }
  const contentType = res.headers.get("content-type") || "";

  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} on ${url}: ${text}`);
    err.status = res.status;
    err.body = text;
    throw err;
  }

  if (contentType.includes("text/event-stream")) {
    const events = parseSseEvents(text);
    return {
      data: events.length === 1 ? events[0] : { events },
      events,
      headers: res.headers,
      status: res.status,
    };
  }

  let data = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`Expected JSON from ${url} but received: ${text.slice(0, 200)}`);
    }
  }
  return {
    data,
    events: null,
    headers: res.headers,
    status: res.status,
  };
}

/**
 * Call a Streamable HTTP MCP endpoint, performing an `initialize` handshake first when needed.
 */
export async function callStreamableMcp({
  url,
  token,
  method,
  params = {},
  clientName = "desktop-agent-mcp",
  clientVersion = "1.0.0",
  skipInitialize = false,
  signal,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
}) {
  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const sendRpc = async (rpcMethod, rpcParams, sessionId) => {
    const rpcId = randomUUID();
    const { data, events, headers } = await fetchJsonOrSse(url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcId,
        method: rpcMethod,
        params: rpcParams,
      }),
      signal,
      timeoutMs,
    });
    // SSE streams may interleave server notifications/logs before the actual response.
    const lastMessage =
      events && events.length > 0
        ? events.find((e) => e?.id === rpcId) || events[events.length - 1]
        : data;
    return {
      message: lastMessage,
      sessionId: headers.get("mcp-session-id") || sessionId || null,
    };
  };

  const sendNotification = async (rpcMethod, sessionId) => {
    try {
      await fetchJsonOrSse(url, {
        method: "POST",
        headers: {
          ...baseHeaders,
          ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: rpcMethod }),
        signal,
        timeoutMs,
      });
    } catch {
      // Notifications are fire-and-forget (servers typically answer 202 with no body).
    }
  };

  let sessionId = null;
  if (!skipInitialize && method !== "initialize") {
    const init = await sendRpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    });
    if (init.message?.error) {
      throw new Error(`MCP initialize failed: ${init.message.error.message || JSON.stringify(init.message.error)}`);
    }
    sessionId = init.sessionId;
    // Spec-compliant servers reject requests until the client confirms initialization.
    await sendNotification("notifications/initialized", sessionId);
  }

  const { message } = await sendRpc(method, params, sessionId);
  if (message?.error) {
    const err = new Error(
      `MCP RPC error (${method}): ${message.error.message || JSON.stringify(message.error)}`
    );
    err.code = message.error.code;
    throw err;
  }
  return message?.result ?? message;
}
