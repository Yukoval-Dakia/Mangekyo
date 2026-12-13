import type { FactId, LoadedModule } from '@mangekyo/kernel/host-api';
import { isSourceFactId } from '@mangekyo/module-activity/views/source-values';
import { todayCalendar } from '@mangekyo/module-activity/views/today-values';
import { isTick, recordParser, tryOr } from '@mangekyo/module-activity/views/validation';
import { allowedTypes, categories } from '@mangekyo/module-activity/views/workspace';
import { workspaceEntryKinds, type WorkspaceAccessRow } from '@mangekyo/module-activity/views/workspace-catalog';
import { WorkbookEvidenceError } from '@mangekyo/module-activity/views/workbook-read-helpers';
import { loadedCommandSchema, RequestError } from './identity.ts';

export function workbookReadFailure(error: unknown): never {
  if (!(error instanceof WorkbookEvidenceError)) throw error;
  const status = { denied: 403, missing: 404, ineligible: 422 }[error.reason];
  throw new RequestError(status, error.message);
}

export const todaySettings = (params: URLSearchParams, now: string) => todayCalendar({
  mode: params.get('mode'), timeZone: params.get('timeZone'), lastOpenedAt: params.get('lastOpenedAt'),
}, now);

const noteRecord = recordParser(() => new Error('安排格式无效。'));

export function prepareOrganizerNote(activity: LoadedModule, input: unknown, newId: FactId) {
  const value = noteRecord(input);
  const create = typeof value.id !== 'string' || !value.id.length;
  const type = create ? 'activity.organizerCreateNote'
    : value.restoreRev === undefined ? 'activity.organizerSaveNote' : 'activity.organizerRestoreNote';
  const target = create ? { ...value, id: newId } : { ...value, expectedRev: value.expectedRev ?? value.rev };
  return { type, input: loadedCommandSchema(activity, type).schema.parse(target) };
}

export class WorkspaceCatalogInputError extends Error {}
export const encodeCursor = (row: Pick<WorkspaceAccessRow, 'id' | 'createdTick'>): string =>
  Buffer.from(JSON.stringify([String(row.createdTick), row.id]), 'utf8').toString('base64url');
const readIntParam = (value: string | null, fallback: number, pattern: RegExp, msg: string, max?: number): number => {
  if (value === null || value === '') return fallback;
  if (!pattern.test(value)) throw new WorkspaceCatalogInputError(msg);
  return max === undefined ? Number(value) : Math.min(Number(value), max);
};
function decodeCursor(value: string | null): { readonly tick: string; readonly id: string } | undefined {
  if (!value) return undefined;
  const parsed = /^[A-Za-z0-9_-]{1,400}$/.test(value)
    ? tryOr(() => JSON.parse(Buffer.from(value, 'base64url').toString('utf8')))
    : undefined;
  if (!Array.isArray(parsed) || parsed.length !== 2 || !isTick(parsed[0]) || !isSourceFactId(parsed[1])) {
    throw new WorkspaceCatalogInputError('分页位置无效。');
  }
  return { tick: parsed[0], id: parsed[1] };
}

const catalogKinds = new Set<string>([...workspaceEntryKinds, 'discipline', 'method', 'archetype', 'textbook', 'capture']);
export function workspaceCatalogQuery(params: URLSearchParams) {
  const limit = readIntParam(params.get('limit'), 20, /^[1-9][0-9]{0,5}$/, '分页数量无效。', 50);
  const cursor = decodeCursor(params.get('cursor'));
  const catParam = params.get('category');
  const category = !catParam || catParam === 'all' ? undefined : categories.find(e => e.id === catParam);
  if (catParam && catParam !== 'all' && !category) throw new WorkspaceCatalogInputError('学习记录分类无效。');
  const kind = params.get('kind');
  if (kind && !catalogKinds.has(kind)) throw new WorkspaceCatalogInputError('工作区条目类型无效。');
  const rawSearch = params.get('query')?.trim();
  if (rawSearch && (rawSearch.length > 120 || /[\u0000-\u001f\u007f]/.test(rawSearch))) {
    throw new WorkspaceCatalogInputError('搜索词无效。');
  }
  return { limit, cursor, kind, query: rawSearch || undefined, types: category ? [...category.types] : [...allowedTypes] };
}
export const workspaceCatalogPage = (params: URLSearchParams) => ({
  offset: readIntParam(params.get('offset'), 0, /^(?:0|[1-9][0-9]{0,7})$/, '内容位置无效。'),
  limit: readIntParam(params.get('limit'), 6_000, /^[1-9][0-9]{0,5}$/, '分页数量无效。', 12_000),
});
