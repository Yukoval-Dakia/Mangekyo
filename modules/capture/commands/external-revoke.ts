import { defineCommand } from '@mangekyo/kernel';
import { externalSourceTarget, readExternalSourceTarget, revokeExternalSourceCommand } from '../views/external-source.ts';

export default defineCommand({
  type: revokeExternalSourceCommand,
  destructive: true,
  schema: { parse: externalSourceTarget },
  async write(ctx, target) {
    const { current } = await readExternalSourceTarget(ctx, target);
    return [{ kind: 'retract', id: current.ref.id, expectedRev: current.ref.rev }];
  },
});
