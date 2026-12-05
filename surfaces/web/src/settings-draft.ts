import type {
  McpServerInput,
  McpServerSummary,
  ModelCapabilities,
  ProviderProfileInput,
  ProviderProfileSummary,
  Settings,
  SettingsUpdate,
} from "./api";

export type VendorModelDraft = {
  id: string;
  model: string;
  label: string;
  reasoningEffort: string;
  capabilities?: ModelCapabilities | undefined;
};

export type VendorDraft = {
  id: string;
  name: string;
  baseUrl: string;
  protocol: ProviderProfileSummary["protocol"];
  hasKey: boolean;
  apiKey: string;
  removeKey: boolean;
  savedBaseUrl: string;
  savedProtocol: ProviderProfileSummary["protocol"];
  models: VendorModelDraft[];
};

export type McpDraft = McpServerSummary & {
  token: string;
  removeToken: boolean;
  savedUrl: string;
  allowedToolsText: string;
};

export type SettingsDraft = {
  routes?: Settings["routes"];
  routeEfforts?: Settings["routeEfforts"];
  activeProviderId: string;
  vendors: VendorDraft[];
  mcpServers: McpDraft[];
  exaKey: string;
  hasExaKey: boolean;
  removeExaKey: boolean;
  allowSearch: boolean;
  visualMode: 'auto' | 'rich' | 'simple';
};

export function newLocalId(prefix: string) {
  const random =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
  return `${prefix}-${random}`;
}

function inferVendorName(baseUrl: string, fallbackLabel: string): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("api.deepseek.com")) return "DeepSeek";
  if (lower.includes("api.openai.com")) return "OpenAI";
  if (lower.includes("api.anthropic.com")) return "Claude";
  if (lower.includes("openrouter.ai")) return "OpenRouter";
  if (lower.includes(":11434")) return "本地 Ollama";
  if (lower.includes(":3425")) return "本地代理";
  if (fallbackLabel && fallbackLabel !== "默认模型" && fallbackLabel !== "新模型") return fallbackLabel;
  try {
    return new URL(baseUrl).hostname || "自定义供应商";
  } catch {
    return "自定义供应商";
  }
}

export function newVendor(id = newLocalId("vendor")): VendorDraft {
  return {
    id,
    name: "新供应商",
    baseUrl: "",
    protocol: "openai",
    hasKey: false,
    apiKey: "",
    removeKey: false,
    savedBaseUrl: "",
    savedProtocol: "openai",
    models: [],
  };
}

export function newMcpServer(): McpDraft {
  return {
    id: newLocalId("mcp"),
    label: "",
    url: "",
    allowedTools: [],
    enabled: true,
    hasToken: false,
    token: "",
    removeToken: false,
    savedUrl: "",
    allowedToolsText: "",
  };
}

export function draftFromSettings(settings: Settings): SettingsDraft {
  const vendors: VendorDraft[] = [];
  const byKey = new Map<string, VendorDraft>();

  for (const provider of settings.providers) {
    const normalizedUrl = provider.baseUrl.trim().replace(/\/+$/, "");
    const groupKey = provider.vendorId || `${provider.protocol}|${normalizedUrl}`;
    let vendor = byKey.get(groupKey);
    if (!vendor) {
      vendor = {
        id: provider.vendorId || `vendor-${vendors.length + 1}`,
        name: provider.vendorName || inferVendorName(provider.baseUrl, provider.label),
        baseUrl: provider.baseUrl,
        protocol: provider.protocol,
        hasKey: provider.hasKey,
        apiKey: "",
        removeKey: false,
        savedBaseUrl: provider.baseUrl,
        savedProtocol: provider.protocol,
        models: [],
      };
      byKey.set(groupKey, vendor);
      vendors.push(vendor);
    } else if (provider.hasKey) {
      vendor.hasKey = true;
    }
    vendor.models.push({
      id: provider.id,
      model: provider.model,
      label: provider.label,
      reasoningEffort: provider.reasoningEffort,
      capabilities: provider.capabilities,
    });
  }

  return {
    routes: settings.routes,
    routeEfforts: settings.routeEfforts,
    activeProviderId: settings.activeProviderId,
    vendors,
    mcpServers: settings.mcpServers.map((server) => ({
      ...server,
      token: "",
      removeToken: false,
      savedUrl: server.url,
      allowedToolsText: server.allowedTools.join(", "),
    })),
    exaKey: "",
    hasExaKey: settings.hasExaKey,
    removeExaKey: false,
    allowSearch: settings.allowSearch,
    visualMode: settings.visualMode ?? "auto",
  };
}

export function allEnabledModels(draft: SettingsDraft) {
  return draft.vendors.flatMap((vendor) =>
    vendor.models.map((item) => ({
      ...item,
      vendorId: vendor.id,
      vendorName: vendor.name,
      baseUrl: vendor.baseUrl,
      protocol: vendor.protocol,
    })),
  );
}

export function sameEndpoint(left: string, right: string) {
  return left.trim().replace(/\/+$/, "") === right.trim().replace(/\/+$/, "");
}

export function vendorKeyConfigured(vendor: VendorDraft) {
  return (
    vendor.hasKey &&
    vendor.protocol === vendor.savedProtocol &&
    sameEndpoint(vendor.baseUrl, vendor.savedBaseUrl) &&
    !vendor.removeKey
  );
}

export function tokenConfigured(server: McpDraft) {
  return server.hasToken && sameEndpoint(server.url, server.savedUrl) && !server.removeToken;
}

export function parseAllowedTools(value: string) {
  return [...new Set(value.split(/[,\n]/).map((tool) => tool.trim()).filter(Boolean))];
}

function mcpPayload(server: McpDraft): McpServerInput {
  const token = server.removeToken ? "" : server.token.trim();
  const label = server.label?.trim() ?? "";
  return {
    id: server.id,
    ...(label ? { label } : {}),
    url: server.url.trim(),
    allowedTools: parseAllowedTools(server.allowedToolsText),
    enabled: server.enabled,
    ...(server.removeToken || token ? { token } : {}),
  };
}

export function settingsPayload(draft: SettingsDraft): SettingsUpdate {
  const exaKey = draft.removeExaKey ? "" : draft.exaKey.trim();
  const providers: ProviderProfileInput[] = [];
  for (const vendor of draft.vendors) {
    const key = vendor.removeKey ? "" : vendor.apiKey.trim();
    const vendorName = vendor.name.trim() || "自定义供应商";
    for (const item of vendor.models) {
      const model = item.model.trim();
      if (!model) continue;
      const label = item.label.trim() && item.label.trim() !== "默认模型" ? item.label.trim() : `${vendorName} · ${model}`;
      providers.push({
        id: item.id,
        vendorId: vendor.id,
        vendorName,
        label,
        baseUrl: vendor.baseUrl.trim(),
        protocol: vendor.protocol,
        model,
        reasoningEffort: item.reasoningEffort.trim() || "default",
        ...(vendor.removeKey || key ? { apiKey: key } : {}),
        ...(item.capabilities ? { capabilities: item.capabilities } : {}),
      });
    }
  }
  const activeProviderId = providers.some((p) => p.id === draft.activeProviderId)
    ? draft.activeProviderId
    : (providers[0]?.id ?? draft.activeProviderId);
  return {
    routes: Object.fromEntries(
      Object.entries(draft.routes ?? {}).filter(([, id]) => providers.some((profile) => profile.id === id)),
    ),
    routeEfforts: Object.fromEntries(
      Object.entries(draft.routeEfforts ?? {}).filter(([, effort]) => typeof effort === "string" && effort.trim().length > 0),
    ),
    activeProviderId,
    providers,
    mcpServers: draft.mcpServers.map(mcpPayload),
    allowSearch: draft.allowSearch,
    visualMode: draft.visualMode,
    ...(draft.removeExaKey || exaKey ? { exaApiKey: exaKey } : {}),
  };
}
