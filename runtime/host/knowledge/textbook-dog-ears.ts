import { factId, isRecord, stableId } from '@mangekyo/kernel';
import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { key, pageId } from '@mangekyo/module-content/views/parse';
import { textbookPageFrom, textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import type { TextbookPageView } from '@mangekyo/module-content/views/textbook-view';
import { learnerPreferenceType, textbookDogEarActivity } from '@mangekyo/module-learner/views/understanding';
import { requestError } from '../core/endpoint-kit.ts';
import { parseRequest, storageRead } from '../core/identity.ts';

const dogEarId = (page: string, block: string) => factId(stableId(textbookDogEarActivity, page, block));

export function parseDogEarScope(scope: unknown) {
  if (!isRecord(scope) || scope.activity !== textbookDogEarActivity) throw requestError(400, '折角范围无效。');
  const context = parseRequest(() => pageId(scope.context), '教材标识无效。');
  const subject = parseRequest(() => key(scope.subject), '教材段落无效。');
  return {
    id: dogEarId(context, subject),
    data: {
      text: '教材折角留展', tags: [textbookDogEarActivity], scope: { activity: textbookDogEarActivity, context, subject },
    },
  };
}

export async function checkDogEarTarget(tx: ReadTransaction, { context, subject }: ReturnType<typeof parseDogEarScope>['data']['scope']) {
  const page = await storageRead(tx).fact(context, { mode: 'following' });
  if (page.type !== textbookPageType || !textbookPageFrom(page).blocks.some(block => block.id === subject)) {
    throw requestError(409, '教材段落已变更，请刷新后再试。');
  }
}

export async function readDogEars(tx: ReadTransaction, page: Pick<TextbookPageView, 'id' | 'blocks'>) {
  const ids = page.blocks.map(block => dogEarId(page.id, block.id));
  const rows = await listLiveFactRows(tx, { types: [learnerPreferenceType], ids, purpose: 'storage', stickyOnly: true });
  const result: Record<string, { id: string; rev: number }> = Object.create(null);
  for (const row of rows) {
    const scope = isRecord(row.data) && row.data.scope;
    if (!isRecord(scope) || scope.activity !== textbookDogEarActivity || scope.context !== page.id) continue;
    if (typeof scope.subject !== 'string' || row.id !== dogEarId(page.id, scope.subject)) continue;
    result[scope.subject] = { id: row.id, rev: row.currentRev };
  }
  return result;
}
