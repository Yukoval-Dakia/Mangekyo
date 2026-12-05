import { randomUUID } from 'node:crypto';
import { normalizeTtsSettings, type TtsStoredSettings } from './tts-options.ts';
import { teachingProfile } from './provider.ts';
import { readModelFallbackRoutes, readModelRouteEfforts, readModelRoutes, type ModelFallbackRoutes, type ModelRouteEfforts, type ModelRoutes, type ModelTask } from './model-routes.ts';
import { inferModelCapabilities, type CapabilitySource, type ModelCapabilities } from './model-discovery.ts';
export type { CapabilitySource, ModelCapabilities } from './model-discovery.ts';

export type ProviderProtocol = 'openai' | 'anthropic';
export type VisualModeSetting = 'auto' | 'rich' | 'simple';

export type ProviderProfile = {
  id: string;
  vendorId?: string;
  vendorName?: string;
  label: string;
  baseUrl: string;
  protocol: ProviderProtocol;
  model: string;
  reasoningEffort: string;
  apiKey: string;
  credentialRevision?: string;
  capabilities?: ModelCapabilities;
};

export type McpServer = {
  id: string;
  label?: string;
  url: string;
  token: string;
  credentialRevision: string;
  allowedTools: string[];
  enabled: boolean;
};

export type StoredSettings = {
  tts?: TtsStoredSettings;
  routes?: ModelRoutes;
  routeEfforts?: ModelRouteEfforts;
  fallbackRoutes?: ModelFallbackRoutes;
  providers: ProviderProfile[];
  activeProviderId: string;
  mcpServers: McpServer[];
  exaApiKey?: string;
  allowSearch: boolean;
  visualMode?: VisualModeSetting;
};

export type ProviderSettings = {
  tts?: TtsStoredSettings;
  routes?: ModelRoutes;
  routeEfforts?: ModelRouteEfforts;
  fallbackRoutes?: ModelFallbackRoutes;
  baseUrl: string;
  model: string;
  protocol: ProviderProtocol;
  reasoningEffort: string;
  apiKey: string;
  capabilities?: ModelCapabilities;
  activeProviderId: string;
  providers: ProviderProfile[];
  mcpServers: McpServer[];
  exaApiKey: string;
  allowSearch: boolean;
  visualMode?: VisualModeSetting;
};

const defaultBaseUrl = 'http://127.0.0.1:3425/v1';
const maximumItems = 100;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const modelIdentifier = /^[A-Za-z0-9._:/@+~-]{1,200}$/;
const effortIdentifier = /^[a-z][a-z0-9._-]{0,31}$/i;
const toolIdentifier = /^[A-Za-z0-9_.:/-]{1,200}$/;

function object(value: unknown, message = '设置文件格式无效。'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function endpoint(value: unknown) {
  if (typeof value !== 'string' || value.length > 2000) throw new Error('请输入有效的服务地址。');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('请输入有效的服务地址。');
  }
  const local = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
  ) {
    throw new Error('服务地址须使用 HTTPS；本机服务也支持 HTTP。地址中不能含凭据、查询或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

function secret(value: unknown, label: string) {
  if (typeof value !== 'string' || value.length > 8192 || /[\r\n\u0000]/.test(value)) {
    throw new Error(`${label}格式无效。`);
  }
  if (label === 'MCP 令牌' && (value.length > 4096 || /[^!-~]/.test(value))) throw new Error('MCP 令牌格式无效。');
  if (label === 'Exa 密钥' && (value.length > 512 || /[^!-~]/.test(value))) throw new Error('Exa 密钥格式无效。');
  return value;
}

function text(value: unknown, label: string, maximum = 120) {
  if (typeof value !== 'string') throw new Error(`${label}格式无效。`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maximum || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error(`${label}格式无效。`);
  }
  return trimmed;
}

function optionalLabel(value: unknown) {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return undefined;
  return text(value, '名称');
}

function identifierOf(value: unknown) {
  if (typeof value !== 'string' || !identifier.test(value)) throw new Error('配置标识无效。');
  return value;
}

function modelOf(value: unknown) {
  if (typeof value !== 'string' || !modelIdentifier.test(value)) throw new Error('模型名称格式无效。');
  return value;
}

function effortOf(value: unknown) {
  if (typeof value !== 'string' || !effortIdentifier.test(value)) throw new Error('思考强度格式无效。');
  return value;
}

function protocolOf(value: unknown): ProviderProtocol {
  if (value === 'openai' || value === 'anthropic') return value;
  throw new Error('模型协议无效。');
}

function booleanOf(value: unknown, label: string) {
  if (typeof value !== 'boolean') throw new Error(`${label}格式无效。`);
  return value;
}

function intRange(value: unknown, label: string, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label}须在 ${min} 到 ${max} 之间。`);
  }
  return value;
}

function readCapabilities(value: unknown): ModelCapabilities | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = object(value, '模型能力参数格式无效。');
  const contextWindow = intRange(raw.contextWindow, '上下文窗口', 1024, 10_000_000);
  const maxOutputTokens = intRange(raw.maxOutputTokens, '最大输出', 128, 2_000_000);
  const autoCompactTokenLimit = raw.autoCompactTokenLimit === undefined || raw.autoCompactTokenLimit === null
    ? undefined
    : intRange(raw.autoCompactTokenLimit, '自动压缩阈值', 1024, contextWindow);
  const supportsVision = raw.supportsVision === undefined ? false : booleanOf(raw.supportsVision, '视觉能力开关');
  const supportsReasoning = raw.supportsReasoning === undefined ? false : booleanOf(raw.supportsReasoning, '推理能力开关');
  const supportsTools = raw.supportsTools === undefined ? true : booleanOf(raw.supportsTools, '工具能力开关');
  const supportsPromptCaching = raw.supportsPromptCaching === undefined ? undefined : booleanOf(raw.supportsPromptCaching, '缓存能力开关');
  let reasoningLevels: string[] | undefined;
  if (raw.reasoningLevels !== undefined) {
    if (!Array.isArray(raw.reasoningLevels) || raw.reasoningLevels.length > 16) throw new Error('思考深度列表无效。');
    reasoningLevels = [...new Set(raw.reasoningLevels.map(lvl => effortOf(lvl)))];
  }
  let inputModalities: string[] | undefined;
  if (raw.inputModalities !== undefined) {
    if (!Array.isArray(raw.inputModalities) || raw.inputModalities.length > 16) throw new Error('输入模态列表无效。');
    inputModalities = [...new Set(raw.inputModalities.map(m => text(m, '输入模态', 32).toLowerCase()))];
  }
  const source: CapabilitySource | undefined =
    raw.source === 'endpoint' || raw.source === 'catalog' || raw.source === 'manual' ? raw.source : undefined;
  return {
    contextWindow,
    maxOutputTokens,
    ...(autoCompactTokenLimit === undefined ? {} : { autoCompactTokenLimit }),
    supportsVision,
    supportsReasoning,
    ...(reasoningLevels?.length ? { reasoningLevels } : {}),
    supportsTools,
    ...(supportsPromptCaching === undefined ? {} : { supportsPromptCaching }),
    ...(inputModalities?.length ? { inputModalities } : {}),
    ...(source === undefined ? {} : { source }),
  };
}

function toolsOf(value: unknown) {
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error('MCP 工具清单格式无效。');
  const tools: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !toolIdentifier.test(entry.trim())) {
      throw new Error('MCP 工具名称格式无效。');
    }
    const tool = entry.trim();
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

export function defaultExaMcpServer(): McpServer {
  return {
    id: 'exa-search',
    label: 'Exa 网络搜索（免密钥）',
    url: 'https://mcp.exa.ai/mcp',
    token: '',
    credentialRevision: 'builtin-exa-v1',
    allowedTools: ['web_search_exa'],
    enabled: true,
  };
}

export function defaultStored(baseUrl?: string, apiKey?: string): StoredSettings {
  return {
    providers: [{
      id: 'default',
      label: '默认模型',
      baseUrl: endpoint(baseUrl || defaultBaseUrl),
      protocol: 'openai',
      model: teachingProfile.model,
      reasoningEffort: teachingProfile.reasoningEffort,
      apiKey: secret(apiKey || '', '模型密钥'),
    }],
    activeProviderId: 'default',
    mcpServers: [defaultExaMcpServer()],
    allowSearch: true,
  };
}

function readProvider(value: unknown, index: number): ProviderProfile {
  const saved = object(value);
  const model = saved.model === undefined ? teachingProfile.model : modelOf(saved.model);
  const vendorId = saved.vendorId === undefined ? undefined : identifierOf(saved.vendorId);
  const vendorName = optionalLabel(saved.vendorName);
  return {
    id: saved.id === undefined ? 'provider-' + index : identifierOf(saved.id),
    ...(vendorId === undefined ? {} : { vendorId }),
    ...(vendorName === undefined ? {} : { vendorName }),
    label: saved.label === undefined ? '默认模型' : text(saved.label, '名称'),
    baseUrl: endpoint(saved.baseUrl),
    protocol: saved.protocol === undefined ? 'openai' : protocolOf(saved.protocol),
    model,
    reasoningEffort:
      saved.reasoningEffort === undefined
        ? (model === teachingProfile.model ? teachingProfile.reasoningEffort : 'default')
        : effortOf(saved.reasoningEffort),
    apiKey: saved.apiKey === undefined ? '' : secret(saved.apiKey, '模型密钥'),
    ...(saved.credentialRevision === undefined ? {} : { credentialRevision: identifierOf(saved.credentialRevision) }),
    ...(saved.capabilities === undefined ? {} : (() => {
      const caps = readCapabilities(saved.capabilities);
      return caps ? { capabilities: caps } : {};
    })()),
  };
}

function readMcpServer(value: unknown, index: number): McpServer {
  const saved = object(value);
  const label = optionalLabel(saved.label);
  return {
    id: saved.id === undefined ? 'mcp-' + index : identifierOf(saved.id),
    ...(label === undefined ? {} : { label }),
    url: endpoint(saved.url),
    token: saved.token === undefined ? '' : secret(saved.token, 'MCP 令牌'),
    credentialRevision: saved.credentialRevision === undefined ? 'initial' : identifierOf(saved.credentialRevision),
    allowedTools: saved.allowedTools === undefined ? [] : toolsOf(saved.allowedTools),
    enabled: saved.enabled === undefined ? true : booleanOf(saved.enabled, 'MCP 开关'),
  };
}

function uniqueIds<T extends { id: string }>(items: readonly T[]): T[] {
  const ids = new Set<string>();
  for (const item of items) {
    if (ids.has(item.id)) throw new Error('配置标识重复。');
    ids.add(item.id);
  }
  return [...items];
}

function visualModeOf(value: unknown): VisualModeSetting {
  if (value === 'auto' || value === 'rich' || value === 'simple') return value;
  if (value === 'off') return 'simple';
  if (value === 'native_only') return 'auto';
  throw new Error('视觉呈现模式无效。');
}

export function normalizeSaved(savedValue: unknown): StoredSettings {
  const saved = object(savedValue);
  const tts = saved.tts === undefined ? {} : { tts: normalizeTtsSettings(saved.tts) };
  const allowSearch = saved.allowSearch === undefined ? false : booleanOf(saved.allowSearch, '搜索开关');
  const visualMode = saved.visualMode === undefined ? undefined : visualModeOf(saved.visualMode);
  const exaApiKey = saved.exaApiKey === undefined ? undefined : secret(saved.exaApiKey, 'Exa 密钥');
  if (saved.providers !== undefined) {
    if (!Array.isArray(saved.providers) || saved.providers.length === 0 || saved.providers.length > maximumItems) {
      throw new Error('设置文件格式无效。');
    }
    const providers = uniqueIds(saved.providers.map(readProvider));
    const activeProviderId =
      typeof saved.activeProviderId === 'string' && providers.some((provider) => provider.id === saved.activeProviderId)
        ? saved.activeProviderId
        : providers[0]!.id;
    if (saved.mcpServers !== undefined && (!Array.isArray(saved.mcpServers) || saved.mcpServers.length > maximumItems)) {
      throw new Error('设置文件格式无效。');
    }
    const mcpServers = uniqueIds((saved.mcpServers ?? []).map(readMcpServer));
    return {
      ...tts,
      providers,
      activeProviderId,
      ...(saved.routes === undefined ? {} : { routes: readModelRoutes(saved.routes, providers) }),
      ...(saved.routeEfforts === undefined ? {} : { routeEfforts: readModelRouteEfforts(saved.routeEfforts) }),
      ...(saved.fallbackRoutes === undefined ? {} : { fallbackRoutes: readModelFallbackRoutes(saved.fallbackRoutes, providers) }),
      mcpServers,
      ...(exaApiKey === undefined ? {} : { exaApiKey }),
      allowSearch,
      ...(visualMode === undefined ? {} : { visualMode }),
    };
  }

  const providers = [{
    id: 'default',
    label: '默认模型',
    baseUrl: endpoint(saved.baseUrl),
    protocol: 'openai' as const,
    model: teachingProfile.model,
    reasoningEffort: teachingProfile.reasoningEffort,
    apiKey: saved.apiKey === undefined ? '' : secret(saved.apiKey, '模型密钥'),
  }];
  return {
    ...tts,
    providers,
    activeProviderId: 'default',
    mcpServers: [],
    ...(exaApiKey === undefined ? {} : { exaApiKey }),
    allowSearch,
    ...(visualMode === undefined ? {} : { visualMode }),
  };
}

export function flatten(stored: StoredSettings, task?: ModelTask, fallbackExaKey = ''): ProviderSettings {
  const profileId = (task && stored.routes?.[task]) || stored.activeProviderId;
  const active =
    stored.providers.find((provider) => provider.id === profileId) ?? stored.providers[0]!;
  const resolveCaps = (p: ProviderProfile): ModelCapabilities => p.capabilities ?? inferModelCapabilities(p.model, p.protocol);
  const taskEffort = task ? stored.routeEfforts?.[task] : undefined;
  return {
    ...(stored.tts ? { tts: stored.tts } : {}),
    ...(stored.routes ? { routes: stored.routes } : {}),
    ...(stored.routeEfforts ? { routeEfforts: stored.routeEfforts } : {}),
    ...(stored.fallbackRoutes ? { fallbackRoutes: stored.fallbackRoutes } : {}),
    baseUrl: active.baseUrl,
    model: active.model,
    protocol: active.protocol,
    reasoningEffort: taskEffort ?? active.reasoningEffort,
    apiKey: active.apiKey,
    capabilities: resolveCaps(active),
    activeProviderId: active.id,
    providers: stored.providers.map((provider) => ({ ...provider, capabilities: resolveCaps(provider) })),
    mcpServers: stored.mcpServers.map((server) => ({ ...server, allowedTools: [...server.allowedTools] })),
    exaApiKey: stored.exaApiKey === undefined ? fallbackExaKey : stored.exaApiKey,
    allowSearch: stored.allowSearch,
    visualMode: stored.visualMode ?? 'auto',
  };
}

export function publicSettings(settings: ProviderSettings) {
  return {
    ...(settings.routes ? { routes: settings.routes } : {}),
    ...(settings.routeEfforts ? { routeEfforts: settings.routeEfforts } : {}),
    ...(settings.fallbackRoutes ? { fallbackRoutes: settings.fallbackRoutes } : {}),
    baseUrl: settings.baseUrl,
    model: settings.model,
    protocol: settings.protocol,
    reasoningEffort: settings.reasoningEffort,
    ...(settings.capabilities ? { capabilities: settings.capabilities } : {}),
    activeProviderId: settings.activeProviderId,
    accountRevision: providerAccount(settings)?.accountRevision,
    providers: settings.providers.map((provider) => ({
      id: provider.id,
      ...(provider.vendorId === undefined ? {} : { vendorId: provider.vendorId }),
      ...(provider.vendorName === undefined ? {} : { vendorName: provider.vendorName }),
      label: provider.label,
      baseUrl: provider.baseUrl,
      protocol: provider.protocol,
      model: provider.model,
      reasoningEffort: provider.reasoningEffort,
      ...(provider.capabilities ? { capabilities: provider.capabilities } : {}),
      accountRevision: provider.credentialRevision,
      hasKey: Boolean(provider.apiKey),
    })),
    mcpServers: settings.mcpServers.map((server) => ({
      id: server.id,
      ...(server.label === undefined ? {} : { label: server.label }),
      url: server.url,
      allowedTools: [...server.allowedTools],
      enabled: server.enabled,
      hasToken: Boolean(server.token),
    })),
    hasKey: Boolean(settings.apiKey),
    hasExaKey: Boolean(settings.exaApiKey),
    allowSearch: settings.allowSearch,
    visualMode: settings.visualMode ?? 'auto',
  };
}

function mergeProvider(
  existing: ProviderProfile | undefined,
  value: unknown,
  vendorFallback?: ProviderProfile,
): ProviderProfile {
  const input = object(value, '模型配置格式无效。');
  const source = existing ?? vendorFallback;
  if (source === undefined && input.baseUrl === undefined) throw new Error('请填写模型服务地址。');
  const baseUrl = input.baseUrl === undefined ? source!.baseUrl : endpoint(input.baseUrl);
  const protocol = input.protocol === undefined ? (source?.protocol ?? 'openai') : protocolOf(input.protocol);
  const model = input.model === undefined ? (existing?.model ?? teachingProfile.model) : modelOf(input.model);
  const defaultEffort = model === teachingProfile.model ? teachingProfile.reasoningEffort : 'default';
  const destinationChanged = source !== undefined && (source.baseUrl !== baseUrl || source.protocol !== protocol);
  const apiKey = input.apiKey === undefined ? (destinationChanged ? '' : source?.apiKey ?? '') : secret(input.apiKey, '模型密钥');
  const label = optionalLabel(input.label);
  const vendorId = input.vendorId === undefined ? existing?.vendorId ?? vendorFallback?.vendorId : identifierOf(input.vendorId);
  const vendorName = input.vendorName === undefined ? existing?.vendorName ?? vendorFallback?.vendorName : optionalLabel(input.vendorName);
  const capabilities = input.capabilities !== undefined
    ? readCapabilities(input.capabilities)
    : existing?.model === model && existing?.protocol === protocol
      ? existing.capabilities
      : inferModelCapabilities(model, protocol);
  return {
    id: existing?.id ?? (input.id === undefined ? randomUUID() : identifierOf(input.id)),
    ...(vendorId === undefined ? {} : { vendorId }),
    ...(vendorName === undefined ? {} : { vendorName }),
    label: label ?? existing?.label ?? '默认模型',
    baseUrl,
    protocol,
    model,
    reasoningEffort:
      input.reasoningEffort === undefined && input.reasoning_effort === undefined
        ? (existing?.model === model ? existing.reasoningEffort : defaultEffort)
        : effortOf(input.reasoningEffort ?? input.reasoning_effort),
    apiKey,
    credentialRevision: existing?.credentialRevision && !destinationChanged && apiKey === existing.apiKey
      ? existing.credentialRevision
      : randomUUID(),
    ...(capabilities ? { capabilities } : {}),
  };
}

function mergeProviderList(prior: ProviderProfile[], value: unknown): ProviderProfile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximumItems) {
    throw new Error('请至少保留一个模型配置。');
  }
  const providers = value.map((entry) => {
    const input = object(entry, '模型配置格式无效。');
    const id = input.id === undefined ? randomUUID() : identifierOf(input.id);
    const existing = prior.find((provider) => provider.id === id);
    const inputBase = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : undefined;
    const vendorFallback = existing
      ? undefined
      : (typeof input.vendorId === 'string' && prior.find((p) => p.vendorId === input.vendorId && p.apiKey)) ||
        (inputBase
          ? prior.find((p) => p.baseUrl === inputBase && p.protocol === (input.protocol ?? 'openai') && p.apiKey)
          : undefined);
    return mergeProvider(existing, { ...input, id }, vendorFallback);
  });
  return uniqueIds(providers);
}

function mergeMcpServer(existing: McpServer | undefined, value: unknown): McpServer {
  const input = object(value, 'MCP 配置格式无效。');
  if (existing === undefined && input.url === undefined) throw new Error('请填写 MCP 服务地址。');
  const url = input.url === undefined ? existing!.url : endpoint(input.url);
  const destinationChanged = existing !== undefined && existing.url !== url;
  const token = input.token === undefined ? (destinationChanged ? '' : existing?.token ?? '') : secret(input.token, 'MCP 令牌');
  const label = input.label === undefined ? existing?.label : optionalLabel(input.label);
  return {
    id: existing?.id ?? (input.id === undefined ? randomUUID() : identifierOf(input.id)),
    ...(label === undefined ? {} : { label }),
    url,
    token,
    credentialRevision: existing && !destinationChanged && token === existing.token ? existing.credentialRevision : randomUUID(),
    allowedTools: input.allowedTools === undefined ? (existing?.allowedTools ?? []) : toolsOf(input.allowedTools),
    enabled: input.enabled === undefined ? (existing?.enabled ?? true) : booleanOf(input.enabled, 'MCP 开关'),
  };
}

function mergeMcpServerList(prior: McpServer[], value: unknown): McpServer[] {
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error('MCP 配置格式无效。');
  const servers = value.map((entry) => {
    const input = object(entry, 'MCP 配置格式无效。');
    const id = input.id === undefined ? randomUUID() : identifierOf(input.id);
    return mergeMcpServer(prior.find((server) => server.id === id), { ...input, id });
  });
  return uniqueIds(servers);
}

export function mergeSettings(prior: StoredSettings, input: Record<string, unknown>): StoredSettings {
  let providers = prior.providers.map((provider) => ({ ...provider }));
  let activeProviderId = prior.activeProviderId;
  let mcpServers = prior.mcpServers.map((server) => ({ ...server, allowedTools: [...server.allowedTools] }));
  let exaApiKey = prior.exaApiKey;
  let allowSearch = prior.allowSearch;
  let visualMode = prior.visualMode;

  if (input.providers !== undefined) {
    providers = mergeProviderList(prior.providers, input.providers);
  } else if (
    ['baseUrl', 'apiKey', 'model', 'reasoningEffort', 'reasoning_effort', 'protocol', 'capabilities'].some(
      (field) => input[field] !== undefined,
    )
  ) {
    const active = providers.findIndex((provider) => provider.id === activeProviderId);
    if (active < 0) throw new Error('当前模型配置不存在。');
    providers[active] = mergeProvider(providers[active], input);
  }

  if (input.activeProviderId !== undefined) {
    const selected = identifierOf(input.activeProviderId);
    if (!providers.some((provider) => provider.id === selected)) throw new Error('所选模型配置不存在。');
    activeProviderId = selected;
  } else if (!providers.some((provider) => provider.id === activeProviderId)) {
    activeProviderId = providers[0]!.id;
  }

  if (input.mcpServers !== undefined) mcpServers = mergeMcpServerList(prior.mcpServers, input.mcpServers);
  if (input.exaApiKey !== undefined) exaApiKey = secret(input.exaApiKey, 'Exa 密钥');
  if (input.allowSearch !== undefined) allowSearch = booleanOf(input.allowSearch, '搜索开关');
  if (input.visualMode !== undefined) visualMode = visualModeOf(input.visualMode);

  const routes = readModelRoutes(input.routes ?? Object.fromEntries(
    Object.entries(prior.routes ?? {}).filter(([, id]) => providers.some(provider => provider.id === id)),
  ), providers);
  const routeEfforts = readModelRouteEfforts(input.routeEfforts ?? prior.routeEfforts);
  const inheritedFallbackChains = Object.entries(prior.fallbackRoutes ?? {})
    .map(([task, chain]) => [task, chain.filter(id => providers.some(provider => provider.id === id))] as const)
    .filter(([, chain]) => chain.length > 0);
  const fallbackRoutes = readModelFallbackRoutes(input.fallbackRoutes ?? Object.fromEntries(inheritedFallbackChains), providers);
  return {
    ...(prior.tts ? { tts: prior.tts } : {}),
    ...(Object.keys(routes).length ? { routes } : {}),
    ...(Object.keys(routeEfforts).length ? { routeEfforts } : {}),
    ...(Object.keys(fallbackRoutes).length ? { fallbackRoutes } : {}),
    providers: providers.map(provider => provider.credentialRevision ? provider : { ...provider, credentialRevision: randomUUID() }),
    activeProviderId,
    mcpServers,
    ...(exaApiKey === undefined ? {} : { exaApiKey }),
    allowSearch,
    ...(visualMode === undefined ? {} : { visualMode }),
  };
}

export function completeReplacement(input: Record<string, unknown>) {
  return (
    (Array.isArray(input.providers) && input.providers.length > 0) ||
    (input.baseUrl !== undefined &&
      input.apiKey !== undefined &&
      input.exaApiKey !== undefined &&
      input.allowSearch !== undefined)
  );
}

export type ProviderAccount = { readonly providerId: string; readonly accountRevision: string };

export function providerAccount(settings: ProviderSettings): ProviderAccount | undefined {
  const accountRevision = settings.providers.find(provider => provider.id === settings.activeProviderId)?.credentialRevision;
  return accountRevision ? { providerId: settings.activeProviderId, accountRevision } : undefined;
}
