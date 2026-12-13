import {
  requestCompletion, TeachingError, type CompletionTransport,
} from '@mangekyo/executor-llm-transport';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';

export function facultyModelBudget(usd: number) {
  let remaining = Math.floor(usd * 1_000_000);
  return (routeId: string, authorize: () => Promise<void>): CompletionTransport => {
    const transport: CompletionTransport = async (endpoint, body, key, requestId, hooks, provider, signal) => {
      const rates = JSON.parse(process.env.MANGEKYO_FACULTY_MODEL_RATES ?? '{}') as Record<
        string,
        { model: string; inputPerMillion: number; outputPerMillion: number }
      >;
      const rate =
        rates[routeId] ??
        (isLocalZeroCostProvider(provider) ? { model: provider.model, inputPerMillion: 0, outputPerMillion: 0 } : undefined);
      if (
        !rate ||
        rate.model !== provider.model ||
        ![rate.inputPerMillion, rate.outputPerMillion].every(v => Number.isFinite(v) && v >= 0)
      ) {
        throw new TeachingError('provider_configuration', '教研模型缺少可核对的价格上限。');
      }
      const { max_tokens, messages } = JSON.parse(body) as { max_tokens: number; messages: unknown[] };
      const maximum = Math.ceil(
        (Buffer.byteLength(body) + 64 * messages.length + 256) * rate.inputPerMillion + max_tokens * rate.outputPerMillion,
      );
      let reserved = 0;
      const response = await requestCompletion(
        endpoint,
        body,
        key,
        requestId,
        {
          ...hooks,
          async dispatchRequest(send) {
            if (!Number.isSafeInteger(maximum) || maximum > remaining)
              throw new TeachingError('evidence_limit', '本次教研模型调用超出剩余支出。');
            await authorize();
            remaining -= maximum;
            reserved += maximum;
            return hooks.dispatchRequest ? hooks.dispatchRequest(send) : send();
          },
        },
        provider,
        signal,
      );
      if (!('rejectedHttpStatus' in response)) {
        const input = response.usage?.cache_total_input_tokens ?? response.usage?.prompt_tokens;
        const output = response.usage?.completion_tokens;
        if (input !== undefined && output !== undefined && input >= 0 && output >= 0) {
          const actual = Math.ceil(input * rate.inputPerMillion + output * rate.outputPerMillion);
          if (Number.isSafeInteger(actual) && reserved) remaining += maximum - actual;
        }
      }
      return response;
    };
    // requestCompletion already watches each attempt; retries sleep between those attempts.
    return Object.assign(transport, { ownsWatchdog: true });
  };
}
