import { z } from "zod";
import { registerTool } from "./helpers.mjs";

export function registerChatGptTools(server, chatgpt) {
  registerTool(
    server,
    "chatgpt_models",
    "List available models in ChatGPT Desktop (both desktop UI picker models and synced account models).",
    {
      includeHidden: z
        .boolean()
        .optional()
        .describe("Include hidden/internal rollout models from backend-api (default: false)"),
    },
    async ({ includeHidden }) => chatgpt.listModels({ includeHidden: Boolean(includeHidden) })
  );

  registerTool(
    server,
    "chatgpt_conversations",
    "List synced ChatGPT conversations accessible from the signed-in ChatGPT Desktop app.",
    {
      limit: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("Max conversations to return (default: 20)"),
      offset: z.number().int().min(0).optional().describe("Pagination offset (default: 0)"),
    },
    async (params) => chatgpt.listConversations(params)
  );

  registerTool(
    server,
    "chatgpt_conversation_read",
    "Read the full ordered turn history of a ChatGPT Desktop conversation by conversationId.",
    {
      conversationId: z.string().min(1).describe("ChatGPT conversation ID (UUID from chatgpt_conversations or delegate_task)"),
    },
    async ({ conversationId }) => chatgpt.readConversation(conversationId)
  );

  registerTool(
    server,
    "chatgpt_open_conversation",
    "Open a specific ChatGPT conversation in the ChatGPT Desktop window, or start a fresh new chat when conversationId is omitted.",
    {
      conversationId: z
        .string()
        .min(1)
        .optional()
        .describe("Optional conversationId to open; omit to start a new chat"),
    },
    async ({ conversationId }) => chatgpt.openConversation(conversationId)
  );

  registerTool(
    server,
    "chatgpt_switch_mode",
    "Switch the unified ChatGPT Desktop window between 'chatgpt' mode and 'codex' mode.",
    {
      mode: z.enum(["chatgpt", "codex"]).describe("Target desktop mode"),
    },
    async ({ mode }) => chatgpt.switchMode(mode)
  );
}
