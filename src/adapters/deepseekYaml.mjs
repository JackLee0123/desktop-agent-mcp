/**
 * Pure YAML helpers for DeepSeek Harness profile overlays (`cordis.patch.yml`).
 * Extracts configured providers/models and updates `agent-default-model`
 * without touching secrets or unrelated patch entries.
 */

export function parseDshModelsFromYaml(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const models = [];
  let defaultModel = null;
  let inDefaultModel = false;
  let currentDefault = {};
  let inProviders = false;
  let providersIndent = -1;
  let currentProvider = null;
  let currentModel = null;

  const flushModel = () => {
    if (currentModel?.id && currentProvider) {
      models.push({
        id: currentModel.id,
        name: currentModel.name || currentModel.id,
        provider: currentProvider,
        qualifiedId: `${currentProvider}::${currentModel.id}`,
      });
    }
    currentModel = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.search(/\S/);

    if (/^-\s+id:\s*agent-default-model\b/.test(trimmed)) {
      flushModel();
      inProviders = false;
      inDefaultModel = true;
      currentDefault = {};
      continue;
    }

    if (inDefaultModel) {
      if (indent === 0 && trimmed.startsWith("- ")) {
        if (currentDefault.model) defaultModel = { ...currentDefault };
        inDefaultModel = false;
      } else {
        const mProv = /^provider:\s*["']?([^"'\s#]+)["']?/.exec(trimmed);
        const mMod = /^model:\s*["']?([^"'#]+?)["']?\s*$/.exec(trimmed);
        if (mProv) currentDefault.provider = mProv[1].trim();
        if (mMod) currentDefault.model = mMod[1].trim();
        continue;
      }
    }

    if (/^providers:\s*$/.test(trimmed)) {
      flushModel();
      inProviders = true;
      providersIndent = indent;
      currentProvider = null;
      continue;
    }

    if (inProviders) {
      if (indent <= providersIndent) {
        flushModel();
        inProviders = false;
        currentProvider = null;
        continue;
      }
      if (indent === providersIndent + 2 && /^([A-Za-z0-9._-]+):\s*$/.test(trimmed)) {
        flushModel();
        currentProvider = trimmed.slice(0, -1).trim();
        continue;
      }
      const idMatch = /^-\s+id:\s*["']?([^"'#]+?)["']?\s*$/.exec(trimmed);
      if (idMatch && currentProvider) {
        flushModel();
        currentModel = { id: idMatch[1].trim(), name: null };
        continue;
      }
      const nameMatch = /^name:\s*["']?([^"'#]+?)["']?\s*$/.exec(trimmed);
      if (nameMatch && currentModel && !currentModel.name) {
        currentModel.name = nameMatch[1].trim();
      }
    }
  }

  flushModel();
  if (inDefaultModel && currentDefault.model) {
    defaultModel = { ...currentDefault };
  }

  return { defaultModel, models };
}

export function updateDshDefaultModelYaml(yamlText, provider, model) {
  const block =
    `- id: agent-default-model\n` +
    `  config:\n` +
    `    provider: ${JSON.stringify(provider)}\n` +
    `    model: ${JSON.stringify(model)}\n`;

  const lines = yamlText.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^-\s+id:\s*agent-default-model\b/.test(l.trim()));
  if (startIdx === -1) {
    const suffix = yamlText.endsWith("\n") || yamlText.length === 0 ? "" : "\n";
    return `${yamlText}${suffix}${block}`;
  }

  let endIdx = startIdx + 1;
  while (endIdx < lines.length) {
    const line = lines[endIdx];
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith("#") && line.search(/\S/) === 0 && trimmed.startsWith("- ")) {
      break;
    }
    endIdx++;
  }

  const nextLines = [...lines.slice(0, startIdx), ...block.trimEnd().split("\n"), ...lines.slice(endIdx)];
  return nextLines.join("\n");
}
