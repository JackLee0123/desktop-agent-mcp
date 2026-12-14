import { spawn } from "node:child_process";

const IS_WIN = process.platform === "win32";

/**
 * Terminate a child process together with all of its descendants.
 *
 * On Windows, `child.kill()` only terminates the direct child. When we spawn through
 * `shell: true` (e.g. `codex.cmd` / `dsh.cmd`), the direct child is `cmd.exe` and the real
 * Node/Electron worker would be orphaned. `taskkill /T /F` removes the whole tree.
 * On POSIX we send SIGTERM and escalate to SIGKILL if the process has not exited.
 */
export function killProcessTree(child, { graceMs = 2000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;

  if (IS_WIN && pid) {
    try {
      const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          child.kill();
        } catch {}
      });
      killer.unref();
      return;
    } catch {
      // fall through to plain kill
    }
  }

  try {
    child.kill("SIGTERM");
  } catch {}
  const timer = setTimeout(() => {
    // `child.killed` only means a signal was sent; check the real exit state instead.
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }, graceMs);
  timer.unref?.();
}

/**
 * Attach no-op error handlers to a child's stdio streams so that EPIPE / ECONNRESET
 * (child exiting before we finish writing) never surfaces as an uncaught exception.
 */
export function guardChildStdio(child, onError) {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr]) {
    stream?.on?.("error", (err) => onError?.(err));
  }
}
