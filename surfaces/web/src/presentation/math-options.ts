import { sanitizeSymKey } from './page-doc-state.ts';

function isTrustedHtmlData(ctx: { command?: string; attributes?: Record<string, string> }): boolean {
  if (ctx.command !== '\\htmlData' || !ctx.attributes) return false;
  const entries = Object.entries(ctx.attributes);
  return entries.length > 0 && entries.every(([key, value]) =>
    (key === 'data-sym' || key === 'data-sym-value') && sanitizeSymKey(value) === value,
  );
}

export const mathOptions = { trust: isTrustedHtmlData, strict: 'ignore', throwOnError: false, maxSize: 10 } as const;
