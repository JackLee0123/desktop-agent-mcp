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
 */
export function registerTool(server, name, description, schema, handler) {
  server.tool(name, description, schema, async (params) => {
    try {
      const result = await handler(params);
      return ok(result);
    } catch (err) {
      return fail(err);
    }
  });
}
