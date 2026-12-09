import { defineDeriver, type GatherContext } from '@mangekyo/kernel';
import slot from '../slots/source-gap-cut.ts';
import { projectFirstCut, type SourceGapCutInput } from '../views/source-gap-cut.ts';

/** The host supplies the already-authorized material, page and weak-point read plan. */
export default defineDeriver({
  name: 'content/source-gap-cut',
  version: 'source_gap_cut_1',
  slot: slot.type,
  async gather(ctx, read: (ctx: GatherContext) => Promise<SourceGapCutInput>) {
    return { kind: 'input', data: await read(ctx), effects: [] };
  },
  derive(input) {
    return { kind: 'value', value: projectFirstCut(input) };
  },
});
