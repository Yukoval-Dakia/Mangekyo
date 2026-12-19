/**
 * Industry-standard LLM model auto-discovery (`/v1/models`, Anthropic `/v1/models`,
 * OpenRouter/Magpie/vLLM/Ollama metadata) + fallback capability catalog.
 */
import { isLocalServiceHost, readBoundedText } from '@mangekyo/executor-connectors/http';
import { isRecord } from '@mangekyo/kernel';
import type { ProviderProtocol } from './provider-settings.ts';

export type CapabilitySource = 'endpoint' | 'catalog' | 'manual';
export type CapabilitiesSource = 'catalog' | 'configured' | 'inferred';

export type ModelCapabilities = {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly autoCompactTokenLimit?: number;
  readonly supportsVision: boolean;
  readonly supportsReasoning: boolean;
  readonly reasoningLevels?: readonly string[];
  readonly supportsTools: boolean;
  readonly supportsPromptCaching?: boolean;
  readonly inputModalities?: readonly string[];
  readonly source?: CapabilitySource;
  readonly capabilitiesSource?: CapabilitiesSource;
};

export type DiscoveredModel = {
  readonly id: string;
  readonly displayName: string;
  readonly ownedBy?: string;
  readonly capabilities: ModelCapabilities;
};

export type DiscoverModelsResult = {
  readonly models: readonly DiscoveredModel[];
  readonly sourceUrl: string;
  readonly protocol: ProviderProtocol;
};

const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;
const EFFORT_RE = /^[a-z][a-z0-9._-]{0,31}$/i;

const positiveInt = (value: unknown, min = 128, max = 10_000_000): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  return n >= min && n <= max ? n : undefined;
};
const firstInt = (values: readonly unknown[], min = 128, max = 10_000_000) =>
  values.map(v => positiveInt(v, min, max)).find((v): v is number => v !== undefined);
const firstBool = (values: readonly unknown[]) => values.find((v): v is boolean => typeof v === 'boolean');
const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()) : [];
const stripRoutingPrefix = (modelId: string): string => {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.lastIndexOf('/');
  return slash >= 0 && slash < lower.length - 1 ? lower.slice(slash + 1) : lower;
};

type CatalogRule = { readonly match: RegExp; readonly caps: Omit<ModelCapabilities, 'source'> };
type CatalogRow = readonly [RegExp, number, number, boolean, boolean, boolean, (readonly string[])?];

const LMH = ['low', 'medium', 'high'] as const;
const LMH_MAX = ['low', 'medium', 'high', 'max'] as const;
const MH_MAX = ['medium', 'high', 'max'] as const;
const MH = ['medium', 'high'] as const;

const CATALOG_ROWS: readonly CatalogRow[] = [
  [/(?:^|-)deepseek-v4/i, 1_000_000, 128_000, true, true, true, MH_MAX],
  [/^deepseek-vl/i, 131_072, 8_192, true, false, true],
  [/(?:^|-)deepseek-(?:r1|reasoner)/i, 131_072, 65_536, false, true, true, LMH],
  [/(?:^|-)deepseek-(?:v3|chat)/i, 131_072, 8_192, false, false, true],
  [/claude-(?:opus|sonnet|haiku)-4/i, 200_000, 64_000, true, true, true, LMH_MAX],
  [/claude-3[.-]7/i, 200_000, 64_000, true, true, true, LMH],
  [/claude-3[.-]5|claude-3/i, 200_000, 8_192, true, false, true],
  [/^gpt-5/i, 400_000, 128_000, true, true, true, LMH],
  [/^gpt-4\.1/i, 1_047_576, 32_768, true, false, true],
  [/^o[34](?:$|-)/i, 200_000, 100_000, true, true, true, LMH],
  [/^o1(?:$|-)/i, 200_000, 100_000, true, true, false, LMH],
  [/^gpt-4o/i, 128_000, 16_384, true, false, true],
  [/^gemini-(?:3|2\.5)/i, 1_048_576, 65_536, true, true, true, LMH],
  [/^gemini-(?:2\.0|1\.5)/i, 1_048_576, 8_192, true, false, true],
  [/^qwen3-?vl|^qwen3-?omni/i, 131_072, 32_768, true, true, true, LMH],
  [/^qwen-vl|^qwen2(?:\.5)?-?vl|^qwen2\.5-?omni/i, 131_072, 8_192, true, false, false],
  [/^qwen3|^qwq/i, 131_072, 32_768, false, true, true, LMH],
  [/^qwen2\.5/i, 131_072, 8_192, false, false, false],
  [/^kimi-vl/i, 128_000, 8_192, true, false, true],
  [/^kimi-k[23]|^moonshot/i, 262_144, 32_768, true, true, true, MH],
  [/^glm-5|^glm-4\.5/i, 200_000, 65_536, true, true, true, ['high', 'max']],
  [/^glm-4/i, 128_000, 16_384, false, false, false],
  [/^grok-[34]/i, 256_000, 65_536, true, true, true, ['low', 'high']],
  [/^llama-?3\.2.*vision/i, 128_000, 8_192, true, false, false],
  [/^minimax-vl/i, 128_000, 8_192, true, false, false],
  [/^llama-?[34]|^mistral|^codestral|^minimax/i, 128_000, 8_192, false, false, false],
];

const MODEL_CATALOG: readonly CatalogRule[] = CATALOG_ROWS.map(
  ([match, contextWindow, maxOutputTokens, supportsVision, supportsReasoning, supportsPromptCaching, reasoningLevels]) => ({
    match,
    caps: {
      contextWindow,
      maxOutputTokens,
      supportsVision,
      supportsReasoning,
      ...(reasoningLevels ? { reasoningLevels } : {}),
      supportsTools: true,
      supportsPromptCaching,
    },
  }),
);

function catalogRule(modelId: string): CatalogRule | undefined {
  const bare = stripRoutingPrefix(modelId);
  const fullLower = modelId.trim().toLowerCase();
  return MODEL_CATALOG.find(rule => rule.match.test(bare) || rule.match.test(fullLower));
}

export function hasCatalogModel(modelId: string): boolean {
  return catalogRule(modelId) !== undefined;
}

export function inferModelCapabilities(modelId: string, protocol: ProviderProtocol = 'openai'): ModelCapabilities {
  const matched = catalogRule(modelId);
  if (matched) return { ...matched.caps, source: 'catalog', capabilitiesSource: 'catalog' };
  return {
    contextWindow: protocol === 'anthropic' ? 200_000 : 128_000,
    maxOutputTokens: 8_192,
    supportsVision: false,
    supportsReasoning: false,
    supportsTools: true,
    supportsPromptCaching: protocol === 'anthropic',
    source: 'catalog',
    capabilitiesSource: 'inferred',
  };
}

/** Configured settings/endpoint capabilities win over catalog metadata and unknown-model defaults. */
export function resolveModelCapabilities(
  modelId: string,
  protocol: ProviderProtocol = 'openai',
  configured?: ModelCapabilities | undefined,
): ModelCapabilities {
  if (!configured) return inferModelCapabilities(modelId, protocol);
  const inferred = inferModelCapabilities(modelId, protocol);
  const explicit = configured.source === 'manual' || configured.source === 'endpoint';
  const origin = configured.capabilitiesSource;
  const capabilitiesSource: CapabilitiesSource = explicit
    ? 'configured'
    : origin === 'catalog' || origin === 'inferred' ? origin : 'configured';
  return { ...inferred, ...configured, source: configured.source ?? 'manual', capabilitiesSource };
}

function parseReasoningLevels(raw: Record<string, unknown>): string[] | undefined {
  const direct = stringList(raw.reasoning_levels).filter(lvl => EFFORT_RE.test(lvl));
  if (direct.length) return [...new Set(direct)];
  if (!Array.isArray(raw.supported_reasoning_levels)) return undefined;
  const levels = raw.supported_reasoning_levels
    .map(item => (typeof item === 'string' ? item : isRecord(item) && typeof item.effort === 'string' ? item.effort : ''))
    .map(s => s.trim())
    .filter(s => EFFORT_RE.test(s));
  return levels.length ? [...new Set(levels)] : undefined;
}

export function parseDiscoveredModel(raw: unknown, protocol: ProviderProtocol = 'openai'): DiscoveredModel | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 200) return undefined;

  const fallback = inferModelCapabilities(id, protocol);
  const topProvider = asRecord(raw.top_provider);
  const limits = asRecord(raw.limits);
  const modalities = asRecord(raw.modalities);
  const architecture = asRecord(raw.architecture);
  const capsObj = asRecord(raw.capabilities);
  const supportedParams = new Set(stringList(raw.supported_parameters).map(s => s.toLowerCase()));

  const epContext = firstInt([
    raw.context_window, raw.context_length, raw.max_context_length, raw.max_model_len,
    raw.max_input_tokens, limits.context, topProvider.context_length,
  ], 1024);
  const epMaxOut = firstInt([
    raw.max_output_tokens, raw.max_completion_tokens, raw.max_tokens,
    limits.output, topProvider.max_completion_tokens,
  ], 128, 2_000_000);

  const inputModalities = [...stringList(modalities.input), ...stringList(architecture.input_modalities)].map(s => s.toLowerCase());
  const archModality = typeof architecture.modality === 'string' ? architecture.modality.toLowerCase() : '';
  const epVision = inputModalities.length
    ? inputModalities.includes('image')
    : archModality
      ? archModality.includes('image')
      : firstBool([raw.vision, capsObj.vision]);

  const reasoningLevels = parseReasoningLevels(raw);
  const epReasoning = firstBool([raw.reasoning, capsObj.reasoning]) ??
    (reasoningLevels?.length || supportedParams.has('reasoning') || supportedParams.has('reasoning_effort') ? true : undefined);
  const epTools = firstBool([raw.tool_call, raw.supports_function_calling, capsObj.tools]) ??
    (supportedParams.size ? supportedParams.has('tools') || supportedParams.has('functions') : undefined);
  const epCaching = firstBool([raw.prompt_caching, raw.supports_prompt_caching]) ??
    (supportedParams.has('cache_control') ? true : undefined);

  const hasEndpointMeta = [epContext, epMaxOut, epVision, epReasoning, epTools].some(v => v !== undefined);
  const displayName = (typeof raw.display_name === 'string' && raw.display_name.trim()) ||
    (typeof raw.name === 'string' && raw.name.trim()) ||
    id;
  const ownedBy = typeof raw.owned_by === 'string' && raw.owned_by.trim() ? raw.owned_by.trim() : undefined;
  const finalReasoning = epReasoning ?? fallback.supportsReasoning;
  const finalLevels = reasoningLevels ?? (finalReasoning ? fallback.reasoningLevels : undefined);
  const finalCaching = epCaching ?? fallback.supportsPromptCaching;

  return {
    id,
    displayName,
    ...(ownedBy ? { ownedBy } : {}),
    capabilities: {
      contextWindow: epContext ?? fallback.contextWindow,
      maxOutputTokens: epMaxOut ?? fallback.maxOutputTokens,
      supportsVision: epVision ?? fallback.supportsVision,
      supportsReasoning: finalReasoning,
      ...(finalLevels?.length ? { reasoningLevels: finalLevels } : {}),
      supportsTools: epTools ?? fallback.supportsTools,
      ...(finalCaching !== undefined ? { supportsPromptCaching: finalCaching } : {}),
      ...(inputModalities.length ? { inputModalities: [...new Set(inputModalities)] } : {}),
      source: hasEndpointMeta ? 'endpoint' : 'catalog',
      capabilitiesSource: hasEndpointMeta ? 'configured' : (fallback.capabilitiesSource ?? 'inferred'),
    },
  };
}

export function modelsEndpointUrl(baseUrl: string, protocol: ProviderProtocol): string {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('请输入有效的服务地址。');
  }
  const local = isLocalServiceHost(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))) {
    throw new Error('服务地址须使用 HTTPS；本机服务也支持 HTTP。');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/models')) url.pathname = path;
  else if (protocol === 'anthropic') url.pathname = path.endsWith('/v1') ? `${path}/models` : `${path}/v1/models`;
  else url.pathname = path ? `${path}/models` : '/v1/models';
  return url.href;
}

async function enrichOllamaContext(
  baseUrl: string,
  models: DiscoveredModel[],
  fetchImpl: typeof fetch,
): Promise<DiscoveredModel[]> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return models;
  }
  const isOllama = parsed.port === '11434' || parsed.pathname.includes('/ollama');
  if (!isOllama || models.every(m => m.capabilities.source === 'endpoint')) return models;
  const showUrl = new URL('/api/show', parsed.origin).href;
  const enriched = [...models];
  await Promise.all(
    enriched.slice(0, Math.min(enriched.length, 12)).map(async (item, idx) => {
      if (item.capabilities.source === 'endpoint') return;
      try {
        const res = await fetchImpl(showUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: item.id }),
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) return;
        const json = JSON.parse(await readBoundedText(res, 512_000, () => new Error('模型列表响应过大。'))) as {
          model_info?: Record<string, unknown>;
          capabilities?: unknown;
        };
        const ctxEntry = Object.entries(json.model_info ?? {}).find(([k]) => k.endsWith('.context_length') || k === 'context_length');
        const ctx = ctxEntry ? positiveInt(ctxEntry[1], 1024) : undefined;
        const caps = new Set(stringList(json.capabilities).map(s => s.toLowerCase()));
        if (ctx !== undefined || caps.size > 0) {
          enriched[idx] = {
            ...item,
            capabilities: {
              ...item.capabilities,
              ...(ctx !== undefined ? { contextWindow: ctx } : {}),
              ...(caps.has('vision') ? { supportsVision: true } : {}),
              ...(caps.has('thinking') || caps.has('reasoning') ? { supportsReasoning: true } : {}),
              ...(caps.has('tools') ? { supportsTools: true } : {}),
              source: 'endpoint',
              capabilitiesSource: 'configured',
            },
          };
        }
      } catch { /* fail-soft enrichment */ }
    }),
  );
  return enriched;
}

export async function discoverProviderModels(options: {
  readonly baseUrl: string;
  readonly protocol: ProviderProtocol;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<DiscoverModelsResult> {
  const sourceUrl = modelsEndpointUrl(options.baseUrl, options.protocol);
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: 'application/json' };
  const key = options.apiKey?.trim();
  if (options.protocol === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (key) headers['x-api-key'] = key;
  } else if (key) {
    headers.authorization = `Bearer ${key}`;
  }

  let res: Response;
  try {
    res = await fetchImpl(sourceUrl, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(error instanceof Error && error.name === 'TimeoutError'
      ? '拉取模型列表超时，请检查服务地址和网络。'
      : '无法连接到模型服务，请检查接口地址是否可达。');
  }
  if (!res.ok) {
    throw new Error(res.status === 401 || res.status === 403
      ? `模型服务拒绝认证（HTTP ${res.status}），请检查 API 密钥。`
      : `无法读取模型列表（HTTP ${res.status}），该接口可能未开放 /models。`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBoundedText(res, MAX_DISCOVERY_BYTES, () => new Error('模型列表响应过大。')));
  } catch {
    throw new Error('模型列表返回格式无效。');
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : isRecord(parsed) && Array.isArray(parsed.models)
        ? parsed.models
        : [];
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const entry of rawList) {
    const item = parseDiscoveredModel(entry, options.protocol);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    models.push(item);
    if (models.length >= 400) break;
  }
  return { models: await enrichOllamaContext(options.baseUrl, models, fetchImpl), sourceUrl, protocol: options.protocol };
}
