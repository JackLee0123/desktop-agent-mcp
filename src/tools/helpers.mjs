export function ok(data) {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function fail(err) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Error: ${err?.message || String(err)}`,
      },
    ],
  };
}

/**
 * Register a tool with consistent JSON response formatting and error catching.
 * The handler receives `(params, extra)` where `extra` is the MCP SDK request context
 * (`signal`, `_meta.progressToken`, `sendNotification`, ...).
 */
export function registerTool(server, name, description, schema, handler) {
  server.tool(name, description, schema, async (params, extra) => {
    try {
      const result = await handler(params, extra);
      return ok(result);
    } catch (err) {
      return fail(err);
    }
  });
}

/**
 * Build a throttled MCP `notifications/progress` reporter for long-running tool calls.
 * Returns `undefined` when the client did not request progress (no `progressToken`).
 * Progress notifications also reset the client-side request timeout in most MCP clients.
 */
export function createProgressReporter(extra, { intervalMs = 1000, previewChars = 160 } = {}) {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || typeof extra?.sendNotification !== "function") return undefined;

  let lastSent = 0;
  let counter = 0;
  return ({ provider, eventCount, partialOutput } = {}) => {
    const now = Date.now();
    if (now - lastSent < intervalMs) return;
    lastSent = now;
    counter++;
    const tail = partialOutput ? partialOutput.slice(-previewChars).replace(/\s+/g, " ").trim() : "";
    extra
      .sendNotification({
        method: "notifications/progress",
        params: {
          progressToken,
          progress: counter,
          message: `[${provider || "task"}] events=${eventCount ?? 0}${tail ? ` | ${tail}` : ""}`,
        },
      })
      .catch(() => {});
  };
}
