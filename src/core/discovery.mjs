import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";

const HOME = homedir();
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const APPDATA = process.env.APPDATA || join(HOME, "AppData", "Roaming");
const LOCALAPPDATA = process.env.LOCALAPPDATA || join(HOME, "AppData", "Local");
const PROGRAM_FILES = process.env.ProgramFiles || "C:\\Program Files";

const shortcutCache = new Map();

/**
 * Return the first candidate path that exists on disk, or empty string if none exist.
 */
export function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return "";
}

/**
 * Resolve a binary name on PATH (`where` on Windows, `which` on POSIX).
 */
export function resolveOnPath(binaryName) {
  try {
    const cmd = IS_WIN ? "where.exe" : "which";
    const out = execFileSync(cmd, [binaryName], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
      windowsHide: true,
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first || "";
  } catch {
    return "";
  }
}

/**
 * On Windows, resolve a desktop application's executable path from Start Menu or Desktop `.lnk` shortcuts.
 * Keeps the repository free of hardcoded drive letters or user-specific install paths.
 */
export function resolveWindowsShortcut(shortcutName) {
  if (!IS_WIN) return "";
  if (shortcutCache.has(shortcutName)) return shortcutCache.get(shortcutName);

  const roots = [
    join(APPDATA, "Microsoft", "Windows", "Start Menu", "Programs"),
    join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
    join(HOME, "Desktop"),
  ].filter((d) => existsSync(d));

  if (roots.length === 0) {
    shortcutCache.set(shortcutName, "");
    return "";
  }

  try {
    const script = [
      "$roots = @(" + roots.map((r) => `'${r.replaceAll("'", "''")}'`).join(",") + ");",
      "$name = '" + shortcutName.replaceAll("'", "''") + "';",
      "$lnk = Get-ChildItem -Path $roots -Recurse -Filter $name -ErrorAction SilentlyContinue | Select-Object -First 1;",
      "if ($lnk) {",
      "  $sh = New-Object -ComObject WScript.Shell;",
      "  $sh.CreateShortcut($lnk.FullName).TargetPath",
      "}",
    ].join(" ");

    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 4000,
      windowsHide: true,
    }).trim();

    const resolved = out && existsSync(out) ? out : "";
    shortcutCache.set(shortcutName, resolved);
    return resolved;
  } catch {
    shortcutCache.set(shortcutName, "");
    return "";
  }
}

const DEFAULT_CHATGPT_CDP_PORT = 9229;

/**
 * Resolve the ChatGPT Desktop executable / execution alias across platforms.
 * On Windows, OpenAI's official unified ChatGPT/Codex MSIX installs `chatgpt-desktop.exe`
 * as a Windows App Execution Alias under `%LOCALAPPDATA%\Microsoft\WindowsApps`.
 */
export function resolveChatGptExecutable() {
  const fromCandidates = firstExisting([
    process.env.CHATGPT_EXE,
    IS_WIN ? join(LOCALAPPDATA, "Microsoft", "WindowsApps", "chatgpt-desktop.exe") : "",
    IS_WIN ? join(LOCALAPPDATA, "Programs", "ChatGPT", "ChatGPT.exe") : "",
    IS_WIN ? join(PROGRAM_FILES, "ChatGPT", "ChatGPT.exe") : "",
    IS_MAC ? "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT" : "",
  ]);
  if (fromCandidates) return fromCandidates;

  if (IS_WIN) {
    const onPath = resolveOnPath("chatgpt-desktop.exe");
    if (onPath) return onPath;
    const fromShortcut = resolveWindowsShortcut("ChatGPT.lnk");
    if (fromShortcut) return fromShortcut;
  }

  return "";
}

/**
 * Resolve runtime configuration for all supported desktop agents without hardcoding user-specific paths.
 */
export function resolveConfig() {
  const codexHome = process.env.CODEX_HOME || join(HOME, ".codex");
  const dshHome = process.env.DSH_HOME || join(HOME, ".dsh");
  const chatgptExe = resolveChatGptExecutable();
  const chatgptCdpPort = Number.parseInt(process.env.CHATGPT_CDP_PORT || "", 10) || DEFAULT_CHATGPT_CDP_PORT;
  const chatgptCdpUrl = (process.env.CHATGPT_CDP_URL || `http://127.0.0.1:${chatgptCdpPort}`).replace(/\/+$/, "");

  const codexJsEntry = firstExisting([
    process.env.CODEX_JS_ENTRY,
    IS_WIN ? join(APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : "",
    "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
  ]);
  const codexBin =
    firstExisting([
      process.env.CODEX_BIN,
      IS_WIN ? join(APPDATA, "npm", "codex.cmd") : "",
    ]) ||
    resolveOnPath(IS_WIN ? "codex.cmd" : "codex") ||
    "codex";

  const cherryExe =
    firstExisting([
      process.env.CHERRY_EXE,
      IS_WIN ? join(LOCALAPPDATA, "Programs", "Cherry Studio", "Cherry Studio.exe") : "",
      IS_WIN ? join(PROGRAM_FILES, "Cherry Studio", "Cherry Studio.exe") : "",
      IS_MAC ? "/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio" : "",
    ]) || resolveWindowsShortcut("Cherry Studio.lnk");

  const dshExe =
    firstExisting([
      process.env.DSH_EXE,
      IS_WIN ? join(LOCALAPPDATA, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe") : "",
      IS_WIN ? join(PROGRAM_FILES, "DeepSeek Harness", "DeepSeek Harness.exe") : "",
      IS_MAC ? "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" : "",
    ]) || resolveWindowsShortcut("DeepSeek Harness.lnk");

  const dshInstallDir = dshExe ? dirname(dshExe) : "";
  const dshAsarPath = dshInstallDir ? join(dshInstallDir, "resources", "app.asar") : "";
  const dshCliScript =
    process.env.DSH_CLI_SCRIPT ||
    (dshAsarPath
      ? join(dshAsarPath, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js")
      : "");
  const dshCliCmd =
    firstExisting([
      process.env.DSH_BIN,
      dshInstallDir ? join(dshInstallDir, "resources", "runtime", "cli", "bin", IS_WIN ? "dsh.cmd" : "dsh") : "",
    ]) || resolveOnPath(IS_WIN ? "dsh.cmd" : "dsh");

  return {
    storeDir: process.env.DESKTOP_AGENT_MCP_HOME || join(HOME, ".desktop-agent-mcp"),
    codex: {
      nodeBin: process.execPath,
      jsEntry: codexJsEntry,
      bin: codexBin,
      home: codexHome,
    },
    cherryStudio: {
      apiUrl: (process.env.CHERRY_API_URL || "http://127.0.0.1:23333").replace(/\/+$/, ""),
      apiKey: process.env.CHERRY_API_KEY || "",
      defaultModel: process.env.CHERRY_DEFAULT_MODEL || "",
      exe: cherryExe,
    },
    deepseekHarness: {
      exe: dshExe,
      asarPath: dshAsarPath,
      cliScript: dshCliScript,
      cliCmd: dshCliCmd,
      home: dshHome,
      sessionMcpStateFile: join(dshHome, "state", "dsh-session-mcp.json"),
      workspaceStateFile: join(dshHome, "storages", "workspace.json"),
    },
    chatgpt: {
      exe: chatgptExe,
      cdpPort: chatgptCdpPort,
      cdpUrl: chatgptCdpUrl,
      defaultModel: process.env.CHATGPT_DEFAULT_MODEL || "",
    },
  };
}

/**
 * Spawn a detached GUI process cleanly without holding open stdio pipes.
 */
export function spawnDetached(command, args = [], { shell = false } = {}) {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    shell,
    windowsHide: false,
  });
  child.unref();
  return child.pid;
}
