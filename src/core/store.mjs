import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Lightweight atomic JSON file store for local MCP state (sessions & model preferences).
 */
export class JsonFileStore {
  constructor(filePath, defaultValue = {}) {
    this.filePath = filePath;
    this.defaultValue = defaultValue;
  }

  read() {
    try {
      if (existsSync(this.filePath)) {
        return JSON.parse(readFileSync(this.filePath, "utf8"));
      }
    } catch {
      // Fallback to default on corrupted or unreadable state
    }
    return structuredClone(this.defaultValue);
  }

  write(data) {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmpPath, this.filePath);
  }
}
