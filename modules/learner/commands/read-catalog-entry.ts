import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { catalogRead, catalogReadId, catalogReadToday, catalogReadType, readCatalogEntry } from '../memorize-read.ts';

export default defineCommand({
  type: readCatalogEntry,
  destructive: true,
  requiredPurpose: 'teaching',
  schema: { parse: catalogRead },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    if (await catalogReadToday(ctx.read, input.catalogId, input.entryId, input.day)) return [];
    const id = catalogReadId(input.catalogId, input.entryId, input.day);
    return [{ kind: 'create', id, factType: catalogReadType, data: input, purpose: ['teaching'], sticky: true }];
  },
});
