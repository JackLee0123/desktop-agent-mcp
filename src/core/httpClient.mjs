import { randomUUID } from "node:crypto";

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
  const res = await fetch(url, options);
  const contentType = res.headers.get("content-type") || "";
  const text = await res.text();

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

  return {
    data: text ? JSON.parse(text) : {},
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
}) {
  const baseHeaders = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const sendRpc = async (rpcMethod, rpcParams, sessionId) => {
    const { data, events, headers } = await fetchJsonOrSse(url, {
      method: "POST",
      headers: {
        ...baseHeaders,
        ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: randomUUID(),
        method: rpcMethod,
        params: rpcParams,
      }),
      signal,
    });
    const lastMessage = events && events.length > 0 ? events[events.length - 1] : data;
    return {
      message: lastMessage,
      sessionId: headers.get("mcp-session-id") || sessionId || null,
    };
  };

  let sessionId = null;
  if (!skipInitialize && method !== "initialize") {
    const init = await sendRpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: clientName, version: clientVersion },
    });
    sessionId = init.sessionId;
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
