import {
  requestId,
  type McpServerInput,
  type McpServerSummary,
  type ModelCapabilities,
  type ProviderProfileInput,
  type ProviderProfileSummary,
  type Settings,
  type SettingsUpdate,
} from './api';
import { taskLabels, type ModelTask } from './model-route';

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
  protocol: ProviderProfileSummary['protocol'];
  hasKey: boolean;
  apiKey: string;
  removeKey: boolean;
  savedBaseUrl: string;
  savedProtocol: ProviderProfileSummary['protocol'];
  models: VendorModelDraft[];
};

export type McpDraft = McpServerSummary & {
  token: string;
  removeToken: boolean;
  savedUrl: string;
  allowedToolsText: string;
};

export type SettingsDraft = {
  routes?: Settings['routes'];
  routeEfforts?: Settings['routeEfforts'];
  activeProviderId: string;
  vendors: VendorDraft[];
  mcpServers: McpDraft[];
  exaKey: string;
  hasExaKey: boolean;
  removeExaKey: boolean;
  allowSearch: boolean;
  visualMode: 'auto' | 'rich' | 'simple';
};

export const DEFAULT_CAPS: ModelCapabilities = {
  contextWindow: 128000, maxOutputTokens: 8192, supportsVision: false, supportsReasoning: false, supportsTools: true,
};

export const VENDOR_PRESETS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', protocol: 'openai' as const },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', protocol: 'openai' as const },
  { id: 'anthropic', name: 'Claude', baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-5', protocol: 'anthropic' as const },
  { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:14b', protocol: 'openai' as const },
] as const;

const VENDOR_URL_HINTS: readonly [string, string][] = [
  ['api.deepseek.com', 'DeepSeek'], ['api.openai.com', 'OpenAI'], ['api.anthropic.com', 'Claude'],
  ['openrouter.ai', 'OpenRouter'], [':11434', '本地 Ollama'], [':3425', '已配置服务'],
];

const EFFORT_LABELS: Record<string, string> = {
  default: '跟随服务默认值', low: 'low · 低', medium: 'medium · 中', high: 'high · 高',
  xhigh: 'xhigh · 很高', max: 'max · 最高', ultra: 'ultra · 极限',
};

const PRIVATE_HOST_RE = /(?:^|\.)(?:localhost|local|internal)\.?$|^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.[\d.]+$/i;

export function isInternalServiceHost(hostname: string): boolean {
  if (hostname.startsWith('[')) return /^\[(?:::|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/i.test(hostname);
  return PRIVATE_HOST_RE.test(hostname) || !hostname.includes('.');
}

/** 只清理显示名，保留服务商命名空间和请求使用的原始模型标识。 */
export function modelDisplayName(model = ''): string {
  return model.trim().replace(/^(?:(?:auto|group)\/\s*)+/i, '');
}

/** 对外展示简洁服务名，不把内部 Docker 网关地址或内网主机名直接暴露给学生。 */
export function friendlyServiceHost(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return '未填写地址';
  try {
    const { hostname } = new URL(trimmed);
    return isInternalServiceHost(hostname) ? '本机 / 内网服务' : hostname;
  } catch {
    return PRIVATE_HOST_RE.test(trimmed) ? '本机 / 内网服务' : '自定义服务';
  }
}

export const newLocalId = (prefix: string) => `${prefix}-${requestId()}`;
export const sameEndpoint = (left: string, right: string) =>
  left.trim().replace(/\/+$/, '') === right.trim().replace(/\/+$/, '');
export const formatEffortOption = (effort: string) => EFFORT_LABELS[effort] ?? effort;
export const parseAllowedTools = (value: string) =>
  [...new Set(value.split(/[,\n]/).map(tool => tool.trim()).filter(Boolean))];

export function formatTokenCount(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens)) return '未知';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(m >= 10 ? 0 : 1)}M`;
  }
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}K` : String(tokens);
}

export function remoteReasoningLevelsFor(model: VendorModelDraft | undefined) {
  const caps = model?.capabilities;
  if (!caps) return { supported: true, levels: ['low', 'medium', 'high'], fromEndpoint: false };
  if (caps.supportsReasoning === false) {
    return { supported: false, levels: [] as string[], fromEndpoint: caps.source === 'endpoint' };
  }
  if (caps.reasoningLevels?.length) {
    return { supported: true, levels: [...caps.reasoningLevels], fromEndpoint: caps.source === 'endpoint' };
  }
  if (caps.source === 'endpoint') return { supported: false, levels: [] as string[], fromEndpoint: true };
  return { supported: true, levels: ['low', 'medium', 'high'], fromEndpoint: false };
}

export function effortChoicesFor(model: VendorModelDraft | undefined, extraEffort?: string): string[] {
  const info = remoteReasoningLevelsFor(model);
  if (!info.supported) return ['default'];
  const set = new Set<string>(['default', ...info.levels]);
  if (model?.reasoningEffort && (model.reasoningEffort === 'default' || info.levels.includes(model.reasoningEffort))) {
    set.add(model.reasoningEffort);
  }
  if (extraEffort) set.add(extraEffort);
  return [...set];
}

export const modelTargets = (draft?: SettingsDraft) => {
  const fallback = draft?.activeProviderId;
  return [fallback, ...(Object.keys(taskLabels) as ModelTask[]).map(task => draft?.routes?.[task] ?? fallback)];
};

function validHttpUrl(value: string) {
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) return false;
  const { protocol } = new URL(trimmed);
  return protocol === 'http:' || protocol === 'https:';
}

function inferVendorName(baseUrl: string, fallbackLabel: string): string {
  const lower = baseUrl.toLowerCase();
  const hint = VENDOR_URL_HINTS.find(([needle]) => lower.includes(needle));
  if (hint) return hint[1];
  if (fallbackLabel && fallbackLabel !== '默认模型' && fallbackLabel !== '新模型') return fallbackLabel;
  try { return new URL(baseUrl).hostname || '自定义供应商'; }
  catch { return '自定义供应商'; }
}

export const newVendor = (id = newLocalId('vendor')): VendorDraft => ({
  id, name: '新供应商', baseUrl: '', protocol: 'openai', hasKey: false,
  apiKey: '', removeKey: false, savedBaseUrl: '', savedProtocol: 'openai', models: [],
});

export const newMcpServer = (): McpDraft => ({
  id: newLocalId('mcp'), label: '', url: '', allowedTools: [], enabled: true,
  hasToken: false, token: '', removeToken: false, savedUrl: '', allowedToolsText: '',
});

export function draftFromSettings(settings: Settings): SettingsDraft {
  const vendors: VendorDraft[] = [];
  const byKey = new Map<string, VendorDraft>();
  for (const p of settings.providers) {
    const groupKey = p.vendorId || `${p.protocol}|${p.baseUrl.trim().replace(/\/+$/, '')}`;
    let vendor = byKey.get(groupKey);
    if (!vendor) {
      vendor = {
        id: p.vendorId || `vendor-${vendors.length + 1}`,
        name: p.vendorName || inferVendorName(p.baseUrl, p.label),
        baseUrl: p.baseUrl, protocol: p.protocol, hasKey: p.hasKey,
        apiKey: '', removeKey: false, savedBaseUrl: p.baseUrl, savedProtocol: p.protocol, models: [],
      };
      byKey.set(groupKey, vendor);
      vendors.push(vendor);
    } else if (p.hasKey) {
      vendor.hasKey = true;
    }
    vendor.models.push({ id: p.id, model: p.model, label: p.label, reasoningEffort: p.reasoningEffort, capabilities: p.capabilities });
  }
  return {
    routes: settings.routes, routeEfforts: settings.routeEfforts, activeProviderId: settings.activeProviderId, vendors,
    mcpServers: settings.mcpServers.map(s => ({ ...s, token: '', removeToken: false, savedUrl: s.url, allowedToolsText: s.allowedTools.join(', ') })),
    exaKey: '', hasExaKey: settings.hasExaKey, removeExaKey: false,
    allowSearch: settings.allowSearch, visualMode: settings.visualMode ?? 'auto',
  };
}

export const allEnabledModels = (draft: SettingsDraft) =>
  draft.vendors.flatMap(v => v.models.map(item => ({ ...item, vendorId: v.id, vendorName: v.name, baseUrl: v.baseUrl, protocol: v.protocol })));

export function withUpdatedVendors(draft: SettingsDraft, vendors: VendorDraft[]): SettingsDraft {
  const flat = vendors.flatMap(v => v.models);
  const validIds = new Set(flat.map(m => m.id));
  return {
    ...draft, vendors,
    activeProviderId: validIds.has(draft.activeProviderId) ? draft.activeProviderId : (flat[0]?.id ?? draft.activeProviderId),
    routes: Object.fromEntries(Object.entries(draft.routes ?? {}).filter(([, pid]) => pid && validIds.has(pid))),
  };
}

export function validateSettingsDraft(
  draft: SettingsDraft,
): { section: 'vendors' | 'tools'; itemId?: string; message: string } | null {
  let enabledCount = 0;
  for (const vendor of draft.vendors) {
    const name = vendor.name || '未命名供应商';
    if (!vendor.baseUrl.trim() || !validHttpUrl(vendor.baseUrl)) {
      return { section: 'vendors', itemId: vendor.id, message: `请为「${name}」填写有效的接口地址。` };
    }
    if (!vendor.models.length) {
      return { section: 'vendors', itemId: vendor.id, message: `请在「${name}」中至少筛选或添加一个模型，或移除该供应商。` };
    }
    if (vendor.models.some(m => !m.model.trim())) {
      return { section: 'vendors', itemId: vendor.id, message: `「${name}」存在空白模型名称。` };
    }
    enabledCount += vendor.models.length;
  }
  if (!enabledCount) return { section: 'vendors', message: '请至少添加一个供应商并筛选一个模型。' };
  if (enabledCount > 100) return { section: 'vendors', message: '已启用的模型总数不能超过 100 个。' };
  for (const server of draft.mcpServers) {
    if (!server.url.trim() || !validHttpUrl(server.url)) {
      return { section: 'tools', itemId: server.id, message: '请填写有效的连接器地址。' };
    }
  }
  return null;
}

export const vendorKeyConfigured = (v: VendorDraft) =>
  v.hasKey && v.protocol === v.savedProtocol && sameEndpoint(v.baseUrl, v.savedBaseUrl) && !v.removeKey;
export const tokenConfigured = (s: McpDraft) =>
  s.hasToken && sameEndpoint(s.url, s.savedUrl) && !s.removeToken;

function mcpPayload(server: McpDraft): McpServerInput {
  const token = server.removeToken ? '' : server.token.trim();
  const label = server.label?.trim() ?? '';
  return {
    id: server.id, ...(label ? { label } : {}), url: server.url.trim(),
    allowedTools: parseAllowedTools(server.allowedToolsText), enabled: server.enabled,
    ...(server.removeToken || token ? { token } : {}),
  };
}

export function settingsPayload(draft: SettingsDraft): SettingsUpdate {
  const exaKey = draft.removeExaKey ? '' : draft.exaKey.trim();
  const providers: ProviderProfileInput[] = [];
  for (const vendor of draft.vendors) {
    const key = vendor.removeKey ? '' : vendor.apiKey.trim();
    const vendorName = vendor.name.trim() || '自定义供应商';
    for (const item of vendor.models) {
      const model = item.model.trim();
      if (!model) continue;
      const label = item.label.trim();
      providers.push({
        id: item.id, vendorId: vendor.id, vendorName,
        label: label && label !== '默认模型' ? label : `${vendorName} · ${model}`,
        baseUrl: vendor.baseUrl.trim(), protocol: vendor.protocol, model,
        reasoningEffort: item.reasoningEffort.trim() || 'default',
        ...(vendor.removeKey || key ? { apiKey: key } : {}),
        ...(item.capabilities ? { capabilities: item.capabilities } : {}),
      });
    }
  }
  const providerIds = new Set(providers.map(p => p.id));
  return {
    routes: Object.fromEntries(Object.entries(draft.routes ?? {}).filter(([, id]) => id && providerIds.has(id))),
    routeEfforts: Object.fromEntries(Object.entries(draft.routeEfforts ?? {}).filter(([, e]) => typeof e === 'string' && e.trim().length > 0)),
    activeProviderId: providerIds.has(draft.activeProviderId) ? draft.activeProviderId : (providers[0]?.id ?? draft.activeProviderId),
    providers, mcpServers: draft.mcpServers.map(mcpPayload),
    allowSearch: draft.allowSearch, visualMode: draft.visualMode,
    ...(draft.removeExaKey || exaKey ? { exaApiKey: exaKey } : {}),
  };
}
