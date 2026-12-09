import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentError,
  runStructuredSkill,
  salvageTruncatedArray,
  type AgentTurnMessage,
  type AgentUsage,
  type StructuredSkillSpec,
} from '@mangekyo/executor-agent-platform';
import {
  ProviderTransportFailure,
  providerEndpoint,
  providerProtocol, readBoundedText,
  type CompletionTransport,
  type ModelCapabilities,
  type TeachingProvider,
} from '@mangekyo/executor-llm-transport';
import { checkRouteCapability, isWeakVisionRouteModel } from '@mangekyo/executor-llm-transport/routing';
import { anthropicRequestBody, readAnthropicCompletion } from '@mangekyo/executor-llm-transport/anthropic';
import { readProviderCompletion } from '@mangekyo/executor-llm-transport/provider-stream';
import { extractIntakePdfLocally, extractLocalDocument, rasterizeIntakePdf } from './local.ts';
import { normalizeImageForVisionOcr, type NormalizedVisionImage, type VisionImageNormalizeOptions } from './image.ts';
import { paperImageIsBlurry } from './paper-extraction.ts';

export async function prepareVisionPdfPages(
  bytes: Buffer,
  name: string,
  pageLimit: number,
  textLimit: number,
  signal?: AbortSignal,
  deps?: {
    rasterizePdf?: typeof rasterizeIntakePdf;
    fallbackExtractLocal?: (kind: string, path: string, bytes: Buffer, limit: number) => Promise<LocalExtractionResult>;
  },
) {
  try {
    const pages = await (deps?.rasterizePdf ?? rasterizeIntakePdf)(bytes, pageLimit, signal);
    return { kind: 'pages' as const, pages: pages.map((p, index) => ({ page: index + 1, bytes: p, name })) };
  } catch {
    if (signal?.aborted) throw signal.reason;
    const local = await (deps?.fallbackExtractLocal
      ? deps.fallbackExtractLocal('pdf', name, bytes, textLimit)
      : extractIntakePdfLocally(bytes, textLimit));
    return { kind: 'fallback' as const, local, reason: `PDF 无法渲染为 1–${pageLimit} 页，已尝试本机文字抽取。` };
  }
}

export type VisionOcrErrorCode =
  | 'invalid_config'
  | 'weak_model_rejected'
  | 'image_error'
  | 'network_error'
  | 'http_error'
  | 'timeout'
  | 'invalid_response';

export class VisionOcrError extends Error {
  constructor(
    readonly code: VisionOcrErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'VisionOcrError';
  }
}

export { isWeakVisionRouteModel as isWeakVisionModel };

export type VisionLlmConfig = {
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly protocol?: 'openai' | 'anthropic' | undefined;
  readonly model: string;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly allowWeakModel?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxTokens?: number | undefined;
  readonly temperature?: number | undefined;
};

const defaultTimeoutMs = 210_000;
const defaultMultiPageTimeoutMs = 240_000;
const defaultMaxTokens = 16_384;
const maxRetryTokens = 32_768;
const minRetryBudgetMs = 20_000;

const clampNumber = (v: number | undefined, fallback: number, min: number, max: number) =>
  v === undefined || !Number.isFinite(v) ? fallback : Math.min(max, Math.max(min, v));

const abortReason = (signal?: AbortSignal) => signal?.reason ?? new DOMException('Aborted', 'AbortError');

export function readVisionLlmConfigFromEnv(env?: Record<string, string | undefined>): VisionLlmConfig | null {
  const source = env ?? process.env;
  const baseUrl = source.MANGEKYO_VISION_OCR_BASE_URL?.trim();
  const model = source.MANGEKYO_VISION_OCR_MODEL?.trim();
  if (!baseUrl || !model) return null;
  const apiKey = source.MANGEKYO_VISION_OCR_API_KEY?.trim();
  const proto = source.MANGEKYO_VISION_OCR_PROTOCOL?.trim();
  const protocol = proto === 'anthropic' || proto === 'openai' ? proto : undefined;
  const rawTimeout = source.MANGEKYO_VISION_OCR_TIMEOUT_MS?.trim();
  const parsedTimeout = rawTimeout ? Number(rawTimeout) : undefined;
  return {
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    ...(protocol ? { protocol } : {}),
    ...(parsedTimeout !== undefined && Number.isFinite(parsedTimeout)
      ? { timeoutMs: clampNumber(parsedTimeout, defaultTimeoutMs, 1000, 600_000) }
      : {}),
  };
}

const defaultVisionSystemPrompt =
  '你是严谨的试卷结构化OCR引擎。只做忠实文字、公式与手写痕迹转写，严禁解题、推导计算或判断学生选项对错；只输出单个合法JSON对象，禁止Markdown围栏与多余文字，不要冗长思考。';
const defaultVisionUserPrompt =
  '请按双栏顺序完整识别这张试卷照片，直接输出严格 JSON（只做忠实转写，严禁解题或判断对错；公式用 LaTeX，严格分离黑笔 studentAnswer 与红笔 redInk，看不清标 unclear，纯讲义放 freeformText，提取 conceptTags，共用材料放 sharedMaterial，小题放 parts）。';

export type LocalExtractionResult = Awaited<ReturnType<typeof extractLocalDocument>>;
export type VisionUsageSummary = { readonly promptTokens?: number; readonly completionTokens?: number; readonly totalTokens?: number };

export type PhotoVisionExtractionInput<TParsed = unknown> = {
  readonly bytes: Buffer;
  readonly storedPath?: string | undefined;
  readonly textLimit: number;
  readonly visionConfig?: VisionLlmConfig | null | undefined;
  readonly systemPrompt?: string | undefined;
  readonly userPrompt?: string | undefined;
  readonly imageOptions?: VisionImageNormalizeOptions | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetch?: typeof fetch | undefined;
  readonly fallbackExtractLocal?: typeof extractLocalDocument | undefined;
  readonly parseStructuredOutput?: ((rawText: string) => TParsed) | undefined;
  readonly checkPaperBlur?: boolean;
};

export type PhotoVisionExtractionResult<TParsed = unknown> =
  | {
      readonly kind: 'vision_llm';
      readonly rawText: string;
      readonly parsed: TParsed;
      readonly model: string;
      readonly normalized: NormalizedVisionImage;
      readonly elapsedMs: number;
      readonly usage?: VisionUsageSummary;
    }
  | {
      readonly kind: 'vision_fallback';
      readonly fallbackReason: string;
      readonly local: LocalExtractionResult;
      readonly normalized: NormalizedVisionImage | null;
      readonly blurred?: true;
    };

type VisionSkillInput<TParsed> = {
  readonly dataUrl: string;
  readonly annotationUrl?: string;
  readonly systemPrompt?: string | undefined;
  readonly userPrompt?: string | undefined;
  readonly parseStructuredOutput?: ((rawText: string) => TParsed) | undefined;
};

export function createVisionOcrSkill<TParsed = unknown>(): StructuredSkillSpec<VisionSkillInput<TParsed>, TParsed> {
  return {
    id: 'vision-ocr',
    mode: 'foreground',
    maxTokens: defaultMaxTokens,
    maxRetryTokens,
    temperature: 0,
    retryOnEmpty: 1,
    retryOnTruncated: true,
    autoRepairRounds: 0,
    minRetryBudgetMs,
    buildPrompt(input): readonly AgentTurnMessage[] {
      const sys = input.systemPrompt ?? defaultVisionSystemPrompt;
      const usr = input.userPrompt ?? defaultVisionUserPrompt;
      const urls = input.annotationUrl ? [input.dataUrl, input.annotationUrl] : [input.dataUrl];
      const images = urls.map(url => ({ type: 'image_url' as const, image_url: { url, detail: 'high' as const } }));
      return [
        ...(sys ? [{ role: 'system' as const, content: sys }] : []),
        { role: 'user' as const, content: [{ type: 'text', text: usr }, ...images] },
      ];
    },
    salvageTruncated: raw =>
      salvageTruncatedArray(
        raw,
        'questions',
        { version: 'vision-paper-ocr-v1', paperTitle: null, subject: null, pageNote: null, freeformText: null },
        { warningKey: 'warnings', warningText: n => `视觉模型输出达到长度上限，已保留前 ${n} 道完整识别的题目，尾部内容请核对原件。` },
      ),
    parse: (extracted, _raw, input) =>
      input.parseStructuredOutput ? input.parseStructuredOutput(JSON.stringify(extracted)) : (extracted as TParsed),
  };
}

function fetchToTransport(fetchImpl: typeof fetch): CompletionTransport {
  return async (endpoint, body, apiKey, clientRequestId, hooks, provider, signal) => {
    const isAnthropic = providerProtocol(provider) === 'anthropic';
    const headers = new Headers({
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      'x-client-request-id': clientRequestId,
      ...(isAnthropic ? { 'anthropic-version': '2023-06-01' } : {}),
    });
    if (apiKey) headers.set(isAnthropic ? 'x-api-key' : 'authorization', isAnthropic ? apiKey : `Bearer ${apiKey}`);
    const payload = isAnthropic ? JSON.stringify(anthropicRequestBody(JSON.parse(body))) : body;
    let response: Response;
    try {
      response = await fetchImpl(endpoint, { method: 'POST', headers, body: payload, ...(signal ? { signal } : {}), redirect: 'error' });
    } catch (err) {
      if (signal?.aborted) throw new ProviderTransportFailure('provider_timeout', '强视觉模型请求超时或已取消。');
      throw new ProviderTransportFailure('provider_unavailable', err instanceof Error ? err.message : String(err));
    }
    if (!response.ok) {
      const detail = (await readBoundedText(response, 8 * 1024).catch(() => '')).slice(0, 500);
      return { rejectedHttpStatus: response.status, ...(detail ? { rejectedReason: detail } : {}) };
    }
    return isAnthropic ? readAnthropicCompletion(response, hooks) : readProviderCompletion(response, hooks);
  };
}

function mapVisionUsage(u: AgentUsage): VisionUsageSummary | undefined {
  if (u.inputTokens === undefined && u.outputTokens === undefined) return undefined;
  const totalTokens = u.inputTokens !== undefined && u.outputTokens !== undefined ? u.inputTokens + u.outputTokens : undefined;
  return {
    ...(u.inputTokens !== undefined ? { promptTokens: u.inputTokens } : {}),
    ...(u.outputTokens !== undefined ? { completionTokens: u.outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function toVisionProvider(config: VisionLlmConfig): TeachingProvider {
  if (!config || typeof config.baseUrl !== 'string' || !config.baseUrl.trim())
    throw new VisionOcrError('invalid_config', '强视觉模型 baseUrl 为空。');
  if (typeof config.model !== 'string' || !config.model.trim()) throw new VisionOcrError('invalid_config', '强视觉模型 model 为空。');
  const model = config.model.trim();
  const gate = checkRouteCapability({ model, protocol: config.protocol, capabilities: config.capabilities }, { vision: true });
  if (!gate.ok) throw new VisionOcrError('invalid_config', `模型「${model}」。${gate.reason}`);
  if (isWeakVisionRouteModel(model) && config.allowWeakModel !== true && config.capabilities?.supportsVision !== true) {
    throw new VisionOcrError(
      'weak_model_rejected',
      `模型「${model}」识别纸面内容可能不准确。可换用更合适的视觉模型、使用本地识别／手动录入，或明确选择继续使用当前模型。`,
    );
  }
  const provider: TeachingProvider = {
    baseUrl: config.baseUrl.trim(),
    model,
    reasoningEffort: 'default',
    capabilities: config.capabilities,
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.protocol ? { protocol: config.protocol } : {}),
  };
  try {
    providerEndpoint(provider);
  } catch (err) {
    throw new VisionOcrError('invalid_config', err instanceof Error ? err.message : '强视觉模型配置无效。');
  }
  return provider;
}

function buildSkillRunOptions(
  provider: TeachingProvider,
  config: VisionLlmConfig,
  opts: { readonly signal?: AbortSignal | undefined; readonly fetch?: typeof fetch | undefined; readonly forceZeroTemp?: boolean },
) {
  return {
    provider,
    stream: false as const,
    timeoutMs: clampNumber(config.timeoutMs, defaultTimeoutMs, 1000, 600_000),
    maxTokens: clampNumber(config.maxTokens, defaultMaxTokens, 256, 128_000),
    temperature: opts.forceZeroTemp ? 0 : clampNumber(config.temperature, 0, 0, 2),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.fetch ? { transport: fetchToTransport(opts.fetch) } : {}),
  };
}

/** Pass an already prepared image through the vision transport without resampling it. */
export async function readPreparedVisionImage<T>(
  image: { readonly mediaType: string; readonly data: string },
  input: Required<Pick<PhotoVisionExtractionInput<T>, 'systemPrompt' | 'userPrompt' | 'parseStructuredOutput'>> & {
    readonly visionConfig: VisionLlmConfig;
    readonly signal?: AbortSignal | undefined;
    readonly fetch?: typeof fetch | undefined;
    readonly singleSend?: boolean;
    readonly annotationUrl?: string;
  },
) {
  const skill = createVisionOcrSkill<T>();
  return runStructuredSkill(
    input.singleSend ? { ...skill, retryOnEmpty: 0, retryOnTruncated: false } : skill,
    {
      dataUrl: `data:${image.mediaType};base64,${image.data}`,
      ...(input.annotationUrl ? { annotationUrl: input.annotationUrl } : {}),
      systemPrompt: input.systemPrompt,
      userPrompt: input.userPrompt,
      parseStructuredOutput: input.parseStructuredOutput,
    },
    buildSkillRunOptions(toVisionProvider(input.visionConfig), input.visionConfig, {
      signal: input.signal,
      fetch: input.fetch,
      forceZeroTemp: true,
    }),
  );
}

function fallbackReasonOf(error: unknown): string {
  if (error instanceof VisionOcrError) {
    if (error.code === 'weak_model_rejected' || error.code === 'invalid_config') return error.message;
    if (error.code === 'timeout') return `强视觉模型请求超时，${error.message}`;
    if (error.code === 'image_error') return `图像预处理失败，${error.message}`;
    return `强视觉模型识别异常，${error.message}`;
  }
  if (error instanceof AgentError) {
    if (error.code === 'timeout') return `强视觉模型请求超时，${error.message}`;
    if (error.code === 'model_unavailable') return `强视觉模型服务异常，${error.message}`;
    return `强视觉模型结果无效，${error.message}`;
  }
  return `强视觉识别失败：${error instanceof Error ? error.message : String(error)}`;
}

export async function extractPhotoWithVisionOrFallback<TParsed = unknown>(
  input: PhotoVisionExtractionInput<TParsed>,
): Promise<PhotoVisionExtractionResult<TParsed>> {
  const localExtract = input.fallbackExtractLocal ?? extractLocalDocument;
  const runLocal = async () => {
    if (input.storedPath) return localExtract('image', input.storedPath, input.bytes, input.textLimit);
    const dir = await mkdtemp(join(tmpdir(), 'mangekyo-vision-'));
    try {
      const p = join(dir, 'page');
      await writeFile(p, input.bytes, { mode: 0o600 });
      return await localExtract('image', p, input.bytes, input.textLimit);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
  if (input.signal?.aborted) throw abortReason(input.signal);
  if (input.visionConfig == null) {
    return { kind: 'vision_fallback', fallbackReason: '未配置视觉模型，已尝试本地识别。', local: await runLocal(), normalized: null };
  }
  let normalized: NormalizedVisionImage | null = null;
  try {
    const provider = toVisionProvider(input.visionConfig);
    try {
      normalized = await normalizeImageForVisionOcr(input.bytes, input.imageOptions);
    } catch (err) {
      throw new VisionOcrError('image_error', `图像预处理失败：${err instanceof Error ? err.message : String(err)}`);
    }
    if (
      input.checkPaperBlur &&
      (await paperImageIsBlurry(normalized.bytes, {
        width: normalized.originalWidth ?? normalized.width,
        height: normalized.originalHeight ?? normalized.height,
      }))
    ) {
      return {
        kind: 'vision_fallback',
        fallbackReason: '原页过于模糊，建议重新拍摄。',
        local: await runLocal(),
        normalized,
        blurred: true,
      };
    }
    const res = await runStructuredSkill(
      createVisionOcrSkill<TParsed>(),
      {
        dataUrl: normalized.dataUrl,
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        parseStructuredOutput: input.parseStructuredOutput,
      },
      buildSkillRunOptions(provider, input.visionConfig, { signal: input.signal, fetch: input.fetch }),
    );
    const usage = mapVisionUsage(res.usage);
    return {
      kind: 'vision_llm',
      rawText: res.rawText,
      parsed: res.output,
      model: res.usage.reportedModel ?? res.usage.model,
      normalized,
      elapsedMs: res.usage.durationMs,
      ...(usage ? { usage } : {}),
    };
  } catch (error) {
    if (input.signal?.aborted) throw input.signal.reason ?? error;
    return { kind: 'vision_fallback', fallbackReason: `${fallbackReasonOf(error)} 已尝试本地识别。`, local: await runLocal(), normalized };
  }
}

export type MultiPageVisionPageInput = {
  readonly page: number;
  readonly bytes: Buffer;
  readonly storedPath?: string | undefined;
  readonly systemPrompt?: string | undefined;
  readonly userPrompt?: string | undefined;
};
export type MultiPageVisionExtractionInput<TParsed = unknown> = Omit<
  PhotoVisionExtractionInput<TParsed>,
  'bytes' | 'storedPath' | 'systemPrompt' | 'userPrompt'
> & {
  readonly pages: readonly MultiPageVisionPageInput[];
  readonly concurrency?: number | undefined;
};
export type MultiPageVisionPageOutcome<TParsed = unknown> = {
  readonly page: number;
  readonly outcome: PhotoVisionExtractionResult<TParsed>;
};

export async function extractMultiPagePaperWithVisionOrFallback<TParsed = unknown>(
  input: MultiPageVisionExtractionInput<TParsed>,
): Promise<{ readonly pages: readonly MultiPageVisionPageOutcome<TParsed>[]; readonly elapsedMs: number }> {
  if (!Array.isArray(input.pages) || !input.pages.length) throw new VisionOcrError('invalid_config', '多页视觉识别至少需要 1 页图片。');
  if (input.signal?.aborted) throw abortReason(input.signal);
  const seen = new Set<number>();
  for (const e of input.pages) {
    if (!Number.isSafeInteger(e.page) || e.page < 1 || seen.has(e.page))
      throw new VisionOcrError('invalid_config', '多页视觉识别页码无效或重复。');
    seen.add(e.page);
  }
  const ordered = [...input.pages].sort((a, b) => a.page - b.page);
  const concurrency = Math.min(ordered.length, Math.floor(clampNumber(input.concurrency, 2, 1, 4)));
  const visionConfig = input.visionConfig
    ? {
        ...input.visionConfig,
        timeoutMs: input.visionConfig.timeoutMs ?? (ordered.length > 1 ? defaultMultiPageTimeoutMs : defaultTimeoutMs),
      }
    : input.visionConfig;
  const results = new Array<MultiPageVisionPageOutcome<TParsed>>(ordered.length);
  const startedAt = Date.now();
  const groupController = new AbortController();
  let cursor = 0;
  const onExternalAbort = () => groupController.abort(input.signal?.reason);
  input.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const worker = async () => {
    while (cursor < ordered.length) {
      if (groupController.signal.aborted) throw abortReason(groupController.signal);
      const index = cursor++;
      const entry = ordered[index]!;
      try {
        results[index] = {
          page: entry.page,
          outcome: await extractPhotoWithVisionOrFallback<TParsed>({
            ...input,
            bytes: entry.bytes,
            storedPath: entry.storedPath,
            visionConfig,
            systemPrompt: entry.systemPrompt,
            userPrompt: entry.userPrompt,
            signal: groupController.signal,
          }),
        };
      } catch (err) {
        if (!groupController.signal.aborted) groupController.abort(err);
        throw err;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
  if (input.signal?.aborted) throw abortReason(input.signal);
  return { pages: results, elapsedMs: Date.now() - startedAt };
}

export type VisionOcrCallTelemetry = {
  readonly page: number;
  readonly totalPages: number;
  readonly route: string;
  readonly requestedModel: string;
  readonly reportedModel: string;
  readonly elapsedMs: number;
  readonly usage?: VisionUsageSummary;
};

export function collectVisionOcrTelemetry<TParsed>(
  pages: readonly MultiPageVisionPageOutcome<TParsed>[],
  meta: { readonly totalPages: number; readonly route: string; readonly requestedModel: string },
): VisionOcrCallTelemetry[] {
  return pages.flatMap(item =>
    item.outcome.kind === 'vision_llm'
      ? [
          {
            page: item.page,
            totalPages: meta.totalPages,
            route: meta.route,
            requestedModel: meta.requestedModel,
            reportedModel: item.outcome.model,
            elapsedMs: item.outcome.elapsedMs,
            ...(item.outcome.usage ? { usage: item.outcome.usage } : {}),
          },
        ]
      : [],
  );
}

export function mapVisionPageOutcomes<TParsed>(pages: readonly MultiPageVisionPageOutcome<TParsed>[]) {
  return pages.map(item =>
    item.outcome.kind === 'vision_llm'
      ? { page: item.page, kind: 'vision_llm' as const, ocr: item.outcome.parsed }
      : { page: item.page, kind: 'vision_fallback' as const, fallbackReason: item.outcome.fallbackReason, local: item.outcome.local },
  );
}

export function visionOcrEffectRecords(
  ownerId: string,
  documentRev: number,
  work: { readonly workId: string; readonly generation: string },
  telemetry: readonly VisionOcrCallTelemetry[],
) {
  return telemetry.map(entry => ({
    ownerKind: 'session' as const,
    ownerId,
    stepKey: `vision-ocr:r${documentRev}:p${entry.page}`,
    label: 'vision-ocr',
    providerEffectId: `vision-ocr:${work.workId}:g${work.generation}:p${entry.page}`,
    input: { model: entry.requestedModel, page: entry.page, totalPages: entry.totalPages },
    result: {
      reportedModel: entry.reportedModel,
      elapsedMs: entry.elapsedMs,
      route: entry.route,
      ...(entry.usage ? { usage: entry.usage } : {}),
    },
  }));
}
