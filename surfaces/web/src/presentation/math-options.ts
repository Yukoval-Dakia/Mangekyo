import { SYM_KEY_RE } from './page-doc-state.ts';

const trustSymHtmlData = (ctx: { command?: string; attributes?: Record<string, string> }) =>
  ctx.command === '\\htmlData' && ctx.attributes !== undefined && Object.keys(ctx.attributes).length > 0 &&
  Object.entries(ctx.attributes).every(([k, v]) => (k === 'data-sym' || k === 'data-sym-value') && SYM_KEY_RE.test(v));

export const mathOptions = { trust: trustSymHtmlData, strict: 'ignore', throwOnError: false, maxSize: 10 } as const;
