/**
 * Industry-standard LLM model auto-discovery (`/v1/models`, Anthropic `/v1/models`,
 * OpenRouter/Magpie/vLLM/Ollama metadata) + fallback capability catalog.
 */
import type { ProviderProtocol } from './provider-settings.ts';

export type CapabilitySource = 'endpoint' | 'catalog' | 'manual';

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

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'host.docker.internal']);
const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024;
const DISCOVERY_TIMEOUT_MS = 10_000;
const EFFORT_RE = /^[a-z][a-z0-9._-]{0,31}$/i;

function positiveInt(value: unknown, min = 128, max = 10_000_000): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  return n >= min && n <= max ? n : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim());
}

function stripRoutingPrefix(modelId: string): string {
  const lower = modelId.trim().toLowerCase();
  const slash = lower.lastIndexOf('/');
  return slash >= 0 && slash < lower.length - 1 ? lower.slice(slash + 1) : lower;
}

type CatalogRule = {
  readonly match: RegExp;
  readonly caps: Omit<ModelCapabilities, 'source'>;
};

const MODEL_CATALOG: readonly CatalogRule[] = [
  {
    match: /(?:^|-)deepseek-v4/i,
    caps: {
      contextWindow: 1_000_000, maxOutputTokens: 128_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['medium', 'high', 'max'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /(?:^|-)deepseek-(?:r1|reasoner)/i,
    caps: {
      contextWindow: 131_072, maxOutputTokens: 65_536, supportsVision: false, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /(?:^|-)deepseek-(?:v3|chat)/i,
    caps: {
      contextWindow: 131_072, maxOutputTokens: 8_192, supportsVision: false, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /claude-(?:opus|sonnet|haiku)-4/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high', 'max'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /claude-3[.-]7/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /claude-3[.-]5|claude-3/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 8_192, supportsVision: true, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^gpt-5/i,
    caps: {
      contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^gpt-4\.1/i,
    caps: {
      contextWindow: 1_047_576, maxOutputTokens: 32_768, supportsVision: true, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^o[34](?:$|-)/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 100_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^o1(?:$|-)/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 100_000, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: false,
    },
  },
  {
    match: /^gpt-4o/i,
    caps: {
      contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: true, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^gemini-(?:3|2\.5)/i,
    caps: {
      contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^gemini-(?:2\.0|1\.5)/i,
    caps: {
      contextWindow: 1_048_576, maxOutputTokens: 8_192, supportsVision: true, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^qwen3|^qwq/i,
    caps: {
      contextWindow: 131_072, maxOutputTokens: 32_768, supportsVision: false, supportsReasoning: true,
      reasoningLevels: ['low', 'medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^qwen2\.5/i,
    caps: {
      contextWindow: 131_072, maxOutputTokens: 8_192, supportsVision: false, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: false,
    },
  },
  {
    match: /^kimi-k[23]|^moonshot/i,
    caps: {
      contextWindow: 262_144, maxOutputTokens: 32_768, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['medium', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^glm-5|^glm-4\.5/i,
    caps: {
      contextWindow: 200_000, maxOutputTokens: 65_536, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['high', 'max'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^glm-4/i,
    caps: {
      contextWindow: 128_000, maxOutputTokens: 16_384, supportsVision: false, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: false,
    },
  },
  {
    match: /^grok-[34]/i,
    caps: {
      contextWindow: 256_000, maxOutputTokens: 65_536, supportsVision: true, supportsReasoning: true,
      reasoningLevels: ['low', 'high'], supportsTools: true, supportsPromptCaching: true,
    },
  },
  {
    match: /^llama-?[34]|^mistral|^codestral|^minimax/i,
    caps: {
      contextWindow: 128_000, maxOutputTokens: 8_192, supportsVision: false, supportsReasoning: false,
      supportsTools: true, supportsPromptCaching: false,
    },
  },
];

function catalogRule(modelId: string): CatalogRule | undefined {
  const bare = stripRoutingPrefix(modelId);
  const fullLower = modelId.trim().toLowerCase();
  return MODEL_CATALOG.find(rule => rule.match.test(bare) || rule.match.test(fullLower));
}

export function hasCatalogModel(modelId: string): boolean {
  return catalogRule(modelId) !== undefined;
}

export function inferModelCapabilities(modelId: string, protocol: ProviderProtocol = 'openai'): ModelCapabilities {
  const bare = stripRoutingPrefix(modelId);
  const matched = catalogRule(modelId);
  const base: Omit<ModelCapabilities, 'source'> = matched
    ? { ...matched.caps }
    : {
      contextWindow: protocol === 'anthropic' ? 200_000 : 128_000,
      maxOutputTokens: 8_192,
      supportsVision: protocol === 'anthropic' || /(?:vision|vl|omni|4o|gemini|claude)/i.test(bare),
      supportsReasoning: /(?:reason|think|r1|qwq|o[134](?:-|$))/i.test(bare),
      supportsTools: true,
      supportsPromptCaching: protocol === 'anthropic',
    };
  const supportsVision = base.supportsVision || /(?:^|[-_])(?:vl|vision|omni)(?:$|[-_])/i.test(bare);
  const contextWindow = /(?:^|[-_])1m(?:$|[-_])/i.test(bare) ? Math.max(base.contextWindow, 1_000_000) : base.contextWindow;
  return { ...base, contextWindow, supportsVision, source: 'catalog' };
}

function parseReasoningLevels(raw: Record<string, unknown>): string[] | undefined {
  const direct = stringList(raw.reasoning_levels).filter(lvl => EFFORT_RE.test(lvl));
  if (direct.length) return [...new Set(direct)];
  if (Array.isArray(raw.supported_reasoning_levels)) {
    const levels: string[] = [];
    for (const item of raw.supported_reasoning_levels) {
      if (typeof item === 'string' && EFFORT_RE.test(item.trim())) levels.push(item.trim());
      else if (item && typeof item === 'object' && typeof (item as { effort?: unknown }).effort === 'string') {
        const eff = (item as { effort: string }).effort.trim();
        if (EFFORT_RE.test(eff)) levels.push(eff);
      }
    }
    if (levels.length) return [...new Set(levels)];
  }
  return undefined;
}

export function parseDiscoveredModel(raw: unknown, protocol: ProviderProtocol = 'openai'): DiscoveredModel | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id || id.length > 200) return undefined;

  const fallback = inferModelCapabilities(id, protocol);
  const topProvider = (obj.top_provider && typeof obj.top_provider === 'object' ? obj.top_provider : {}) as Record<string, unknown>;
  const limits = (obj.limits && typeof obj.limits === 'object' ? obj.limits : {}) as Record<string, unknown>;
  const modalities = (obj.modalities && typeof obj.modalities === 'object' ? obj.modalities : {}) as Record<string, unknown>;
  const architecture = (obj.architecture && typeof obj.architecture === 'object' ? obj.architecture : {}) as Record<string, unknown>;
  const capsObj = (obj.capabilities && typeof obj.capabilities === 'object' ? obj.capabilities : {}) as Record<string, unknown>;
  const supportedParams = new Set(stringList(obj.supported_parameters).map(s => s.toLowerCase()));

  const epContext =
    positiveInt(obj.context_window, 1024) ??
    positiveInt(obj.context_length, 1024) ??
    positiveInt(obj.max_context_length, 1024) ??
    positiveInt(obj.max_model_len, 1024) ??
    positiveInt(obj.max_input_tokens, 1024) ??
    positiveInt(limits.context, 1024) ??
    positiveInt(topProvider.context_length, 1024);

  const epMaxOut =
    positiveInt(obj.max_output_tokens, 128, 2_000_000) ??
    positiveInt(obj.max_completion_tokens, 128, 2_000_000) ??
    positiveInt(obj.max_tokens, 128, 2_000_000) ??
    positiveInt(limits.output, 128, 2_000_000) ??
    positiveInt(topProvider.max_completion_tokens, 128, 2_000_000);

  const inputModalities = [
    ...stringList(modalities.input),
    ...stringList(architecture.input_modalities),
  ].map(s => s.toLowerCase());
  const archModality = typeof architecture.modality === 'string' ? architecture.modality.toLowerCase() : '';
  const epVision = inputModalities.length
    ? inputModalities.includes('image')
    : archModality
      ? archModality.includes('image')
      : typeof obj.vision === 'boolean'
        ? obj.vision
        : typeof capsObj.vision === 'boolean'
          ? capsObj.vision
          : undefined;

  const reasoningLevels = parseReasoningLevels(obj);
  const epReasoning =
    typeof obj.reasoning === 'boolean'
      ? obj.reasoning
      : typeof capsObj.reasoning === 'boolean'
        ? capsObj.reasoning
        : reasoningLevels?.length
          ? true
          : supportedParams.has('reasoning') || supportedParams.has('reasoning_effort')
            ? true
            : undefined;

  const epTools =
    typeof obj.tool_call === 'boolean'
      ? obj.tool_call
      : typeof obj.supports_function_calling === 'boolean'
        ? obj.supports_function_calling
        : typeof capsObj.tools === 'boolean'
          ? capsObj.tools
          : supportedParams.size
            ? supportedParams.has('tools') || supportedParams.has('functions')
            : undefined;

  const epCaching =
    typeof obj.prompt_caching === 'boolean'
      ? obj.prompt_caching
      : typeof obj.supports_prompt_caching === 'boolean'
        ? obj.supports_prompt_caching
        : supportedParams.has('cache_control')
          ? true
          : undefined;

  const hasEndpointMeta =
    epContext !== undefined || epMaxOut !== undefined || epVision !== undefined || epReasoning !== undefined || epTools !== undefined;

  const displayName =
    (typeof obj.display_name === 'string' && obj.display_name.trim()) ||
    (typeof obj.name === 'string' && obj.name.trim()) ||
    id;
  const ownedBy = typeof obj.owned_by === 'string' && obj.owned_by.trim() ? obj.owned_by.trim() : undefined;

  const finalReasoning = epReasoning ?? fallback.supportsReasoning;
  const finalLevels = reasoningLevels ?? (finalReasoning ? fallback.reasoningLevels : undefined);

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
      ...(epCaching !== undefined || fallback.supportsPromptCaching !== undefined
        ? { supportsPromptCaching: epCaching ?? fallback.supportsPromptCaching }
        : {}),
      ...(inputModalities.length ? { inputModalities: [...new Set(inputModalities)] } : {}),
      source: hasEndpointMeta ? 'endpoint' : 'catalog',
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
  const local = LOCAL_HOSTS.has(url.hostname.toLowerCase());
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
  ) {
    throw new Error('服务地址须使用 HTTPS；本机服务也支持 HTTP。');
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (path.endsWith('/models')) {
    url.pathname = path;
  } else if (protocol === 'anthropic') {
    url.pathname = path.endsWith('/v1') ? `${path}/models` : `${path}/v1/models`;
  } else {
    url.pathname = path ? `${path}/models` : '/v1/models';
  }
  return url.href;
}

async function readBoundedText(response: Response, limitBytes = MAX_DISCOVERY_BYTES): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, limitBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel();
        throw new Error('模型列表响应过大。');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function enrichOllamaContext(
  baseUrl: string,
  models: DiscoveredModel[],
  fetchImpl: typeof fetch,
): Promise<DiscoveredModel[]> {
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { return models; }
  const isOllama = parsed.port === '11434' || parsed.pathname.includes('/ollama');
  if (!isOllama || models.every(m => m.capabilities.source === 'endpoint')) return models;
  const showUrl = new URL('/api/show', parsed.origin).href;
  const enriched = [...models];
  const limit = Math.min(enriched.length, 12);
  await Promise.all(
    enriched.slice(0, limit).map(async (item, idx) => {
      if (item.capabilities.source === 'endpoint') return;
      try {
        const res = await fetchImpl(showUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: item.id }),
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) return;
        const json = JSON.parse(await readBoundedText(res, 512_000)) as {
          model_info?: Record<string, unknown>;
          capabilities?: unknown;
        };
        const info = json.model_info ?? {};
        let ctx: number | undefined;
        for (const [k, v] of Object.entries(info)) {
          if (k.endsWith('.context_length') || k === 'context_length') {
            ctx = positiveInt(v, 1024);
            if (ctx) break;
          }
        }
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
            },
          };
        }
      } catch {
        // fail-soft enrichment
      }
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
    res = await fetchImpl(sourceUrl, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch (error) {
    const msg = error instanceof Error && error.name === 'TimeoutError'
      ? '拉取模型列表超时，请检查服务地址和网络。'
      : '无法连接到模型服务，请检查接口地址是否可达。';
    throw new Error(msg);
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error(`模型服务拒绝认证（HTTP ${res.status}），请检查 API 密钥。`);
    }
    throw new Error(`无法读取模型列表（HTTP ${res.status}），该接口可能未开放 /models。`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBoundedText(res));
  } catch {
    throw new Error('模型列表返回格式无效。');
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)
      ? (parsed as { data: unknown[] }).data
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
        ? (parsed as { models: unknown[] }).models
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
  const enriched = await enrichOllamaContext(options.baseUrl, models, fetchImpl);
  return { models: enriched, sourceUrl, protocol: options.protocol };
}
