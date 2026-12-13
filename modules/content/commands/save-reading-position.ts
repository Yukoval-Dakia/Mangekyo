import { defineCommand, isFactReadDenied, type FactWrite } from '@mangekyo/kernel';
import { findFact } from '../views/parse.ts';
import { readingPosition, readingPositionId, readingPositionType, saveReadingPositionCommand } from '../views/reading-position.ts';

export default defineCommand({
  type: saveReadingPositionCommand,
  requiredPurpose: 'storage',
  destructive: false,
  schema: { parse: readingPosition },
  async write(ctx, data): Promise<readonly FactWrite[]> {
    const id = readingPositionId(data.sourceId);
    const current = await findFact(ctx.read, id).catch(error => {
      if (isFactReadDenied(error) && error.reason === 'retracted') return undefined;
      throw error;
    });
    if (!current) return [{ kind: 'create', id, factType: readingPositionType, purpose: ['storage'], data, recreateIfRetracted: true }];
    if (current.type !== readingPositionType) throw new Error('阅读位置记录类型无效。');
    return [{ kind: 'correct', id, expectedRev: current.ref.rev, sticky: false, data }];
  },
});
