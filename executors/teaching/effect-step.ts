import { isRecord, type Json, type JsonObject } from '@mangekyo/kernel';
import type { TeachingDependencies, TeachingModelStep, TeachingDispatch } from './index.ts';
import { completionUsage, TeachingError } from '@mangekyo/executor-llm-transport';

type Invoke = Parameters<TeachingDependencies['runEffect']>[1];

export function teachingEffectStep(step: TeachingModelStep, invoke: Invoke, basis: JsonObject, memorySend?: JsonObject) {
  const internalProvider = step.provider.startsWith('tool:') || step.provider.startsWith('turn:');
  return {
    request: {
      stepKey: String(step.index), label: internalProvider ? step.provider : 'teaching-model',
      input: { digest: step.requestDigest, provider: step.provider, model: step.model, ...basis },
    },
    async invoke(requestId: string, dispatch: TeachingDispatch): Promise<string | { reply: string; sent: JsonObject; reportedModel?: string; usage?: JsonObject }> {
      try {
        const passDispatch =
          step.provider.startsWith('tool:mcp:') ||
          step.provider === 'tool:exa_search' ||
          step.provider.startsWith('turn:') ||
          Boolean(step.jitContext) ||
          Boolean(step.compaction);
        const reply = await (passDispatch ? invoke(requestId, dispatch) : dispatch(() => invoke(requestId)));
        if (!memorySend) return reply;
        const base = { reply, sent: { ...memorySend, requestId } };
        if (typeof reply !== 'string') return base;
        let parsed: unknown;
        try { parsed = JSON.parse(reply); } catch { return base; }
        if (!isRecord(parsed)) return base;
        const reportedModel = typeof parsed.reportedModel === 'string' && parsed.reportedModel ? parsed.reportedModel : undefined;
        let usage: JsonObject | undefined;
        try { usage = completionUsage(parsed.usage) as JsonObject | undefined; } catch { usage = undefined; }
        return { ...base, ...(reportedModel ? { reportedModel } : {}), ...(usage ? { usage } : {}) };
      } catch (error) {
        console.warn('模型调用未能确认', requestId, error instanceof TeachingError ? error.code : 'transport_error');
        throw error;
      }
    },
    reply(result: Json) {
      if (typeof result === 'string') return result;
      if (memorySend && isRecord(result) && typeof result.reply === 'string') return result.reply;
      throw new Error('Invalid stored model response');
    },
  };
}
