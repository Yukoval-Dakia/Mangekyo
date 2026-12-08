// Reactive placeholder interpolation for GenUI live text and figure annotations.
import { isRecord } from '@mangekyo/contracts/presentation';

const REACTIVE_PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_.-]{0,63})(?::\.([0-4])f)?\}\}/g;

function formatReactiveValue(value: unknown, precision?: string): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '—';
    if (precision !== undefined) {
      const fixed = value.toFixed(Number(precision));
      return /^-0(?:\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed;
    }
    const trimmed = value
      .toFixed(2)
      .replace(/\.00$/, '')
      .replace(/(\.\d)0$/, '$1');
    return trimmed === '-0' ? '0' : trimmed;
  }
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '—';
  try {
    return JSON.stringify(value);
  } catch {
    return '—';
  }
}

export function interpolateReactiveText(text: string, state: Readonly<Record<string, unknown>>): string {
  if (!text || !text.includes('{{') || !isRecord(state)) return text;
  return text.replace(REACTIVE_PLACEHOLDER_RE, (match, key: string, precision?: string) =>
    Object.hasOwn(state, key) ? formatReactiveValue(state[key], precision) : match,
  );
}
