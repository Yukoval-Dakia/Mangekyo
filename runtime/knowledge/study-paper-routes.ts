import type { StudioRouteKit } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import type { KnowledgeRouteDeps } from './routes.ts';
import { readQuestionImage, readWorkbookQuestionImage } from './question-image.ts';

export function examTaperHandler(organizer: KnowledgeRouteDeps['organizer']) {
  return async (_params: unknown, url: URL) => {
    const { policy, anxious } = await organizer.examTaper(url.searchParams);
    if (!policy) return { taper: null, anxious };
    if (policy.stage === 'exam_day') {
      return { taper: { stage: policy.stage, date: policy.date, title: policy.title ?? null, stableTopics: [], pocketTopics: [], reviews: [] }, anxious };
    }
    const { examTaper, items, protectedItems } = await organizer.today(url.searchParams);
    return {
      taper: examTaper ? {
        ...examTaper,
        reviews: [...protectedItems, ...items.map(item => item.candidate)]
          .flatMap(candidate => candidate.open && candidate.state !== 'completed'
            ? [{ title: candidate.title, open: candidate.open }] : []),
      } : null,
      anxious,
    };
  };
}

export function questionImageHandler(
  db: NonNullable<KnowledgeRouteDeps['db']>, parseRev: (url: URL) => number | undefined,
): Parameters<StudioRouteKit['raw']>[2] {
  return async (_req, res, [id], url) => {
    const rev = parseRev(url), blockId = url.searchParams.get('blockId'), itemId = url.searchParams.get('itemId');
    if (!id || !rev || Boolean(blockId) === Boolean(itemId)) throw new RequestError(400, '题图需要固定版本与题位或块标识。');
    const send = (png: Buffer) => res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff' }).end(png);
    const image = await (itemId ? readWorkbookQuestionImage(db, id, rev, itemId, send)
      : readQuestionImage(db, id, rev, blockId ?? '', send)).catch(() => undefined);
    if (!image) throw new RequestError(404, '题图暂不可读。');
  };
}
