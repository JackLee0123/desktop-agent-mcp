import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const serverEntry = join(__dirname, "..", "src", "index.mjs");

async function callTool(client, name, args = {}, timeout = 120_000) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout });
  const text = res.content?.map((c) => c.text).join("\n") || "";
  if (res.isError) return { isError: true, raw: text };
  try {
    return { isError: false, data: JSON.parse(text) };
  } catch {
    return { isError: false, raw: text };
  }
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
  });

  const client = new Client({ name: "live-smoke-client", version: "1.0.0" });
  await client.connect(transport);

  const { tools } = await client.listTools();
  console.log(`Connected! Registered tools (${tools.length}):`, tools.map((t) => t.name).join(", "));

  console.log("\n=== 1. desktop_agents_status ===");
  const status = await callTool(client, "desktop_agents_status");
  console.log(JSON.stringify(status.data, null, 2));

  console.log("\n=== 2. list_models (all providers) ===");
  const models = await callTool(client, "list_models");
  for (const [provider, entry] of Object.entries(models.data || {})) {
    console.log(`- ${provider}: ok=${entry.ok}, count=${entry.models?.length ?? 0}`);
  }

  if (status.data?.cherry_studio?.available && models.data?.cherry_studio?.models?.length) {
    const cherryModel =
      process.env.LIVE_CHERRY_MODEL ||
      models.data.cherry_studio.models.find((m) => /flash|mini/i.test(m.shortName))?.shortName ||
      models.data.cherry_studio.models[0].shortName;
    console.log(`\n=== 3. live cherry_studio (${cherryModel}) ===`);
    const res = await callTool(client, "delegate_task", {
      provider: "cherry_studio",
      model: cherryModel,
      prompt: "Reply with exactly one word: PONG",
      maxTokens: 32,
      timeoutMs: 30_000,
    });
    console.log("status:", res.data?.status, "output:", res.data?.output);
  }

  if (status.data?.codex?.available) {
    console.log("\n=== 4. live codex (read-only, low effort) ===");
    const res = await callTool(client, "delegate_task", {
      provider: "codex",
      ...(process.env.LIVE_CODEX_MODEL ? { model: process.env.LIVE_CODEX_MODEL } : {}),
      prompt: "Reply with exactly one word: CODEX_OK. Do not run any commands.",
      cwd: join(__dirname, ".."),
      sandbox: "read-only",
      approvalPolicy: "never",
      effort: "low",
      timeoutMs: 60_000,
    });
    console.log("status:", res.data?.status, "output:", res.data?.output, "error:", res.data?.error || "none");
  }

  if (status.data?.deepseek_harness?.available) {
    const dshModels = models.data?.deepseek_harness?.models || [];
    const dshModel =
      process.env.LIVE_DSH_MODEL ||
      dshModels.find((m) => m.profiles?.includes("headless") && !/gguf/i.test(m.id))?.qualifiedId ||
      undefined;
    console.log(`\n=== 5. live deepseek_harness (${dshModel || "default"}) ===`);
    const res = await callTool(client, "delegate_task", {
      provider: "deepseek_harness",
      ...(dshModel ? { model: dshModel } : {}),
      prompt: "Reply with exactly one word: DSH_OK. Do not run any tools.",
      cwd: join(__dirname, ".."),
      timeoutMs: 60_000,
    });
    console.log("status:", res.data?.status, "output:", res.data?.output, "usage:", res.data?.usage);
  }

  if (status.data?.chatgpt?.available) {
    console.log("\n=== 6. live chatgpt (desktop CDP) ===");
    const convs = await callTool(client, "chatgpt_conversations", { limit: 3 });
    console.log("recent conversations:", convs.data?.items?.length ?? 0);
    const res = await callTool(client, "delegate_task", {
      provider: "chatgpt",
      ...(process.env.LIVE_CHATGPT_MODEL ? { model: process.env.LIVE_CHATGPT_MODEL } : {}),
      prompt: "Reply with exactly one word: CHATGPT_OK",
      timeoutMs: 60_000,
    });
    console.log(
      "status:",
      res.data?.status,
      "sessionId:",
      res.data?.sessionId,
      "model:",
      res.data?.model,
      "output:",
      res.data?.output,
      "error:",
      res.data?.error || "none"
    );
  }

  await client.close();
  console.log("\nLive smoke test complete.");
}

main().catch((err) => {
  console.error("Live smoke test failed:", err);
  process.exit(1);
});
