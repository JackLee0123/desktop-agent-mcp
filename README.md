# desktop-agent-mcp

一个轻量、模块化的 **Model Context Protocol (MCP)** 服务端，让 **Antigravity**（或任意支持 MCP 的 AI 客户端）通过标准 MCP 接口原生控制、编排与切换你本地桌面端的四大 AI Agent：

- **Codex** — 通过 `codex app-server --stdio` 原生 JSON-RPC 2.0 协议通信（与本地 Codex CLI / Desktop 共享 `~/.codex` 会话与配置）
- **Cherry Studio** — 通过内置本地 API Server（默认 `http://127.0.0.1:23333`）调用全部已配置模型、持久化多轮对话、知识库 RAG 检索以及 Cherry Studio 托管的 MCP 代理
- **DeepSeek Harness** — 双模对接：无 Shell 直调 `dsh --profile headless --json`（支持 `--patch` 动态切模型、共享 `~/.dsh/sessions`）+ 读取工作区/模型配置 + 桌面端打开时桥接 `dsh-session-mcp`
- **ChatGPT Desktop** — 通过本地 Chrome DevTools Protocol (CDP，默认 `http://127.0.0.1:9229`) 原生连接官方 ChatGPT 桌面端（`chatgpt-desktop.exe` / `ChatGPT.app`），直接复用桌面端已登录态发送多轮对话、切换桌面模型、拉取/读取云端同步会话，并在 ChatGPT / Codex 双模式间切换

---

## 架构设计

借鉴 [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) 的 **Provider Adapter 分层** 与 **Orchestrator MCP 编排总线** 思想，但彻底去除了 Electron / Effect-TS 等重型依赖，采用纯 Node.js ESM 分层实现：

```text
Antigravity / Any MCP Client
        │  MCP (Stdio JSON-RPC)
        ▼
  src/index.mjs ──► src/server.mjs (Composition Root)
        │
        ├── src/tools/                  # 按领域拆分的 MCP Toolkit
        │     ├── orchestrator.mjs      # 统一状态、模型列表/默认切换、同步/异步任务委派
        │     ├── codex.mjs             # Codex 线程、代码审查
        │     ├── cherry.mjs            # Cherry 会话、知识库 RAG、MCP Proxy
        │     ├── deepseek.mjs          # DeepSeek Harness 模型、工作区、Session MCP
        │     └── chatgpt.mjs           # ChatGPT 桌面端模型、会话列表/读取、模式切换
        │
        ├── src/orchestrator.mjs        # 与具体 Provider 解耦的异步/同步任务编排器
        │
        ├── src/adapters/               # 实现统一 Provider 契约的各桌面端适配器
        │     ├── codex.mjs             # codex app-server (JSON-RPC 2.0)
        │     ├── cherry.mjs            # Cherry Studio Local HTTP API
        │     ├── deepseek.mjs          # DeepSeek Harness CLI + Session MCP
        │     └── chatgpt.mjs           # ChatGPT Desktop CDP + WebView API
        │
        └── src/core/                   # 可复用基础设施层
              ├── discovery.mjs         # 跨平台路径与 Windows 快捷方式自动发现（无硬编码路径）
              ├── cdpClient.mjs         # 零依赖原生 WebSocket CDP 客户端
              ├── jsonRpcStdio.mjs      # 通用 Stdio JSON-RPC 2.0 客户端
              ├── httpClient.mjs        # 通用 HTTP / SSE / Streamable HTTP MCP 客户端
              ├── provider.mjs          # Provider 注册表与统一接口契约
              └── store.mjs             # 原子化本地 JSON 持久化存储
```

---

## 快速开始

### 1. 安装依赖

要求 Node.js `>= 20.0.0`。

```bash
git clone https://github.com/JackLee0123/desktop-agent-mcp.git
cd desktop-agent-mcp
npm install
```

### 2. 配置到 Antigravity

编辑 `~/.gemini/config/mcp_config.json`（参考 [mcp_config.example.json](./mcp_config.example.json)）：

```json
{
  "mcpServers": {
    "desktop-agent-mcp": {
      "command": "node",
      "args": ["/path/to/desktop-agent-mcp/src/index.mjs"],
      "env": {
        "CHERRY_API_URL": "http://127.0.0.1:23333"
      }
    }
  }
}
```

保存后在 Antigravity 右上角 **Additional Options (...) → MCP Servers** 中刷新连接即可使用。

> 同样适用于 Codex、Cherry Studio、Claude Code、Cursor 等任意标准 Stdio MCP 客户端。

---

## MCP 工具一览（共 29 个）

### 统一编排与模型管理（`src/tools/orchestrator.mjs`）
| 工具名 | 说明 |
| :--- | :--- |
| `desktop_agents_status` | 一键检测 Codex、Cherry Studio、DeepSeek Harness、ChatGPT Desktop 的在线状态、默认模型与本地端点 |
| `desktop_agent_launch` | 拉起指定桌面端 GUI 应用（ChatGPT Desktop 会自动携带 `--remote-debugging-port` 启动） |
| `list_models` | 统一查询单个或全部四端桌面应用的可用模型列表 |
| `set_default_model` | 持久化切换指定端的默认模型（Codex 写 `config.toml`，DSH 更新 `cordis.patch.yml`，Cherry / ChatGPT 写本地偏好并同步切换桌面模型） |
| `delegate_task` | 向四端任意 Agent 委派任务，支持同步 (`wait=true`)、异步后台并行 (`wait=false`)、单次切模型、`sessionId` 续聊、MCP 进度通知与客户端取消联动 |
| `delegate_broadcast` | 将同一提示词并行扇出到多个桌面端 Agent（支持按 provider 分别指定模型），一次取回全部结果或批量异步任务 ID |
| `task_status` | 查询委派任务的当前状态、耗时、事件数、运行中 `partialOutput` 实时片段与最终输出 |
| `task_wait` | 等待单个 (`taskId`) 或多个 (`taskIds`, 支持 `mode="all" \| "any"`) 后台异步任务完成并取回结果 |
| `task_cancel` | 中断正在运行的任务（Codex `turn/interrupt` / Cherry HTTP Abort / DSH 进程树终止 / ChatGPT 桌面点击停止） |
| `task_list` | 列出近期任务列表（支持按 provider/status 过滤） |
| `task_clear` | 清理已完成的历史任务记录（支持按 `olderThanMs` 过滤，保留运行中任务） |

### Codex 专有工具（`src/tools/codex.mjs`）
| 工具名 | 说明 |
| :--- | :--- |
| `codex_models` | 列出 Codex 可用模型 |
| `codex_threads` | 列出本地 Codex 历史线程（与 Codex CLI / Desktop 互通） |
| `codex_thread_read` | 读取指定 Codex 线程的完整对话记录 |
| `codex_review` | 调用 Codex 原生 `review/start` 执行代码审查（未提交改动 / 分支对比 / Commit / 自定义指令） |

### Cherry Studio 专有工具（`src/tools/cherry.mjs`）
| 工具名 | 说明 |
| :--- | :--- |
| `cherry_models` | 列出 Cherry Studio 中配置的全部模型 |
| `cherry_sessions` | 列出、读取详情 (`action="get"`) 或清理持久化多轮对话会话 |
| `cherry_kb_list` | 列出 Cherry Studio 知识库（需配置 `CHERRY_API_KEY`） |
| `cherry_kb_search` | 在 Cherry Studio 知识库中进行 RAG 语义检索 |
| `cherry_mcp_list` | 列出 Cherry Studio 内托管的 MCP 服务 |
| `cherry_mcp_call` | 通过 Streamable HTTP 代理调用 Cherry Studio 内部的 MCP 工具 |

### DeepSeek Harness 专有工具（`src/tools/deepseek.mjs`）
| 工具名 | 说明 |
| :--- | :--- |
| `dsh_models` | 解析并列出 DeepSeek Harness 配置的全部上游 provider 与模型 |
| `dsh_workspaces` | 列出本地 DeepSeek Harness 工作区与持久化会话 ID |
| `dsh_session_mcp` | 桥接调用 DeepSeek Harness 桌面端内置的 `dsh-session-mcp` 服务 |

### ChatGPT Desktop 专有工具（`src/tools/chatgpt.mjs`）
| 工具名 | 说明 |
| :--- | :--- |
| `chatgpt_models` | 列出 ChatGPT 桌面端可用模型（含桌面模型选择器与账号已同步模型） |
| `chatgpt_conversations` | 列出 ChatGPT 桌面端已登录账号的历史会话 |
| `chatgpt_conversation_read` | 按 `conversationId` 读取指定 ChatGPT 会话的完整多轮对话记录 |
| `chatgpt_open_conversation` | 在 ChatGPT 桌面端窗口中打开指定会话（省略 `conversationId` 则开启新聊天） |
| `chatgpt_switch_mode` | 在统一版 ChatGPT 桌面端中切换 `chatgpt` / `codex` 模式 |

---

## 环境变量（全部可选，默认自动发现）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CHERRY_API_URL` | `http://127.0.0.1:23333` | Cherry Studio 本地 API Server 地址 |
| `CHERRY_API_KEY` | 空 | Cherry Studio `设置 → API Server` 中的密钥（调用知识库与 MCP 代理时需要） |
| `CHERRY_DEFAULT_MODEL` | 自动选择 | Cherry Studio 默认模型覆盖 |
| `CHERRY_EXE` | 自动探测 | 手动指定 Cherry Studio 可执行文件路径 |
| `CODEX_BIN` / `CODEX_JS_ENTRY` / `CODEX_HOME` | 自动探测 | 覆盖 Codex CLI 入口或 `~/.codex` 目录 |
| `DSH_EXE` / `DSH_BIN` / `DSH_HOME` | 自动探测 | 覆盖 DeepSeek Harness 可执行文件或 `~/.dsh` 目录 |
| `CHATGPT_EXE` | 自动探测 | 手动指定 ChatGPT Desktop 可执行文件路径（Windows 默认自动发现 `chatgpt-desktop.exe`） |
| `CHATGPT_CDP_PORT` / `CHATGPT_CDP_URL` | `9229` / `http://127.0.0.1:9229` | ChatGPT Desktop 本地 CDP 调试端口/地址 |
| `CHATGPT_DEFAULT_MODEL` | 跟随桌面当前模型 | ChatGPT Desktop 默认模型覆盖（如 `GPT-6.2`） |
| `DESKTOP_AGENT_MCP_HOME` | `~/.desktop-agent-mcp` | 本 MCP 服务持久化会话与偏好的目录 |

---

## 测试

```bash
# 运行快速离线单元测试（含核心层、编排器、MCP 协议内存联调）
npm test

# 运行真机三端端到端联调测试
npm run test:live
```

## License

[MIT](./LICENSE)
