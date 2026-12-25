import {
  requestCompletion, TeachingError, type CompletionTransport, type ProviderHooks,
} from '@mangekyo/executor-llm-transport';
import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';

type FacultyRate = { model: string; inputPerMillion: number; outputPerMillion: number };
export type FacultySpendReservation = (maximumMicros: number, local: boolean) => Promise<void>;

export function facultyModelRate(
  routeId: string, provider: { baseUrl: string; apiKey?: string | undefined; model?: string | undefined },
) {
  if (isLocalZeroCostProvider(provider)) return { inputPerMillion: 0, outputPerMillion: 0 };
  try {
    const rates = JSON.parse(process.env.MANGEKYO_FACULTY_MODEL_RATES ?? '{}') as Record<string, FacultyRate>;
    const rate = rates[routeId];
    if (!rate || rate.model !== provider.model ||
        ![rate.inputPerMillion, rate.outputPerMillion].every(v => Number.isFinite(v) && v >= 0)) return undefined;
    return rate;
  } catch {
    return undefined;
  }
}

export function facultyModelBudget(usd: number, reserve?: FacultySpendReservation) {
  let remaining = Math.floor(usd * 1_000_000);
  return (routeId: string, authorize: () => Promise<void>, dispatch?: ProviderHooks['dispatchRequest']): CompletionTransport => {
    const transport: CompletionTransport = async (endpoint, body, key, requestId, hooks, provider, signal) => {
      const local = isLocalZeroCostProvider(provider);
      const rate = facultyModelRate(routeId, provider);
      if (!rate) throw Object.assign(new TeachingError('provider_configuration', '后台整理缺少可核对的模型价格。'), {
        responseCode: 'cloud_price_unavailable',
      });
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
            await authorize();
            if (!Number.isSafeInteger(maximum) || maximum < 0 || maximum > remaining || (!local && usd <= 0))
              throw Object.assign(new TeachingError('evidence_limit', '本次教研模型调用超出剩余支出。'), {
                responseCode: 'faculty_budget_exhausted',
              });
            remaining -= maximum;
            await reserve?.(maximum, local).catch(error => {
              remaining += maximum;
              throw error;
            });
            reserved += maximum;
            const invoke = () => hooks.dispatchRequest ? hooks.dispatchRequest(send) : send();
            return dispatch ? dispatch(invoke) : invoke();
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
