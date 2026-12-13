export const PROVIDER_IDS = /** @type {const} */ ([
  "codex",
  "cherry_studio",
  "deepseek_harness",
  "chatgpt",
]);

/**
 * Create a typed provider registry mapping provider IDs to adapter instances.
 * Each adapter implements:
 * - id: string
 * - status(): Promise<object>
 * - listModels(): Promise<Array<object>>
 * - setDefaultModel(model, options?): Promise<object>
 * - runTask(input): Promise<object>
 * - launch(): object
 * - close(): void
 */
export function createProviderRegistry(adapters) {
  const map = new Map();
  for (const adapter of adapters) {
    if (!adapter?.id) {
      throw new Error("Every provider adapter must define a non-empty `id`.");
    }
    map.set(adapter.id, adapter);
  }

  return {
    get(id) {
      const adapter = map.get(id);
      if (!adapter) {
        throw new Error(`Unknown provider "${id}". Valid providers: ${Array.from(map.keys()).join(", ")}`);
      }
      return adapter;
    },
    all() {
      return Array.from(map.values());
    },
    ids() {
      return Array.from(map.keys());
    },
    closeAll() {
      for (const adapter of map.values()) {
        adapter.close?.();
      }
    },
  };
}
