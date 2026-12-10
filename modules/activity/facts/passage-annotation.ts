import { defineFact, parseFactRevisionBasis, type JsonObject } from '@mangekyo/kernel';
import { factIdParser, positiveRevision, recordParser, textValue, utcTimestamp } from '../views/validation.ts';

const invalid = () => new Error('标注内容或依据无效。');
const object = recordParser(invalid);
const id = factIdParser(invalid);
const text = (value: unknown, limit: number) => textValue(value, invalid, { limit });

export default defineFact({
  type: 'activity.passageAnnotation',
  schema: { parse(input: unknown) {
    const row = object(input);
    const sourceId = id(row.sourceId);
    const kind = row.kind;
    if (kind !== 'highlight' && kind !== 'note') throw invalid();
    if (!Array.isArray(row.basis) || row.basis.length < 1 || row.basis.length > 2) throw invalid();
    const basis = row.basis.map(parseFactRevisionBasis);
    if (!basis.some(w => w.id === sourceId) || new Set(basis.map(w => w.id)).size !== basis.length) throw invalid();
    return {
      annotationId: id(row.annotationId), sourceId, requestId: text(row.requestId, 100), kind,
      ref: text(row.ref, 1300), rev: positiveRevision(row.rev, invalid), anchor: object(row.anchor) as JsonObject,
      createdAt: utcTimestamp(row.createdAt, invalid), updatedAt: utcTimestamp(row.updatedAt, invalid),
      ...(row.note === undefined ? {} : { note: text(row.note, 500) }),
      ...(row.deleted === true ? { deleted: true as const } : {}),
      basis,
    };
  } },
});
