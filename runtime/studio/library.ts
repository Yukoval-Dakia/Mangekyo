import { factId, isFactReadDenied, listFactIds, mapKernelError, type CommandHooks, type Db, type Json } from '../../kernel/src/host-api.ts';
import { gatherSnapshot } from '../../kernel/src/derivations/gather.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { storagePurpose } from '../../modules/activity/library-values.ts';
import { captureMaterial } from '../../modules/capture/intake-values.ts';
import { materialType, textMaterial } from '../../modules/content/text-material.ts';
import { goalType, setStudyGoal, studyGoal } from '../../modules/plan/goal-values.ts';
import { openVocabCueHost } from '../../modules/learner/vocab-cue-host.ts';
import { createStudioCommandHooks } from './command-hooks.ts';
import { endpointCommand, endpointRequestId, openStudioEndpointHost, requestError } from './endpoint-kit.ts';
import { parseRequest, purpose, stableId, studioLearner } from './identity.ts';
import { readMaterialText } from './reading.ts';
const validate = <Value>(parse: (input: unknown) => Value, input: unknown, message: string) => parseRequest(() => parse(input), message);
export function openLibrary(db: Db, captureModule: LoadedModule, content: LoadedModule, plan: LoadedModule, learner: LoadedModule,
  hooks: CommandHooks = createStudioCommandHooks()) {
  const host = openStudioEndpointHost(db);
  const exec = host.boundHandler([captureModule, content, plan], hooks, undefined, { crossModuleWrites: { [captureMaterial]: { create: [materialType] } } });
  const write = (type: string, requestId: string, input: Json, deletionWatermark?: string) =>
    exec(endpointCommand(storagePurpose, type, stableId('library', requestId), input, deletionWatermark))
      .catch(error => { throw mapKernelError(error, { duplicate_command: () => requestError(409, '同一个请求标识已经用于不同内容。') }); });
  const reading = async (id: string) => {
    const material = await host.snapshot(tx => readMaterialText(tx, id));
    if (!material) throw requestError(404, '找不到这份材料。');
    return material;
  };
  const vocabCue = openVocabCueHost({ purpose, snapshot: host.snapshot, lockedTx: host.lockedTx, fail: requestError,
    gatherIn: (tx, run) => gatherSnapshot({ ...db, snapshot: (_, read) => read(tx) }, { learner: studioLearner, purpose }, run), command: input => host.boundHandler([learner], hooks)({ purpose, ...input }) });
  return {
    vocabCue,
    reading,
    snapshot: () => host.snapshot(async tx => {
      const read = host.read(tx, storagePurpose);
      const readValue = (id: string) => read.fact(factId(id), { mode: 'following' }).then(f => ({ value: f.value, learningUse: f.purpose.includes('teaching') || f.purpose.includes('all') }), e => isFactReadDenied(e) ? null : Promise.reject(e));
      const [materialIds, [latestGoal]] = await Promise.all([listFactIds(tx, { types: [materialType], includeRetracted: true, order: 'created_desc' }), listFactIds(tx, { types: [goalType], includeRetracted: true, order: 'created_desc', limit: 1 })]);
      const materials = [];
      for (const id of materialIds) {
        const fact = await readValue(id);
        if (fact !== null) materials.push({ id, learningUse: fact.learningUse, ...textMaterial(fact.value) });
      }
      const goal = latestGoal ? await readValue(latestGoal) : null;
      return { materials, goal: goal === null ? null : studyGoal(goal.value).text };
    }),
    async capture(input: { requestId: unknown; title: unknown; text: unknown }, deletionWatermark = '0') {
      const requestId = endpointRequestId(input), id = factId(stableId('text-material', requestId));
      await write(captureMaterial, requestId, { id, data: { ...validate(textMaterial, input, '请输入材料标题（最多 240 字）和正文（最多 4000 字）。'), savedAt: new Date().toISOString() } }, deletionWatermark);
      return { id };
    },
    async setGoal(input: { requestId: unknown; text: unknown }) {
      const requestId = endpointRequestId(input);
      return write(setStudyGoal, requestId, { id: factId(stableId('study-goal', requestId)), data: validate(studyGoal, input, '请输入最多 4000 字的目标，或留空清除。') });
    },
  };
}
