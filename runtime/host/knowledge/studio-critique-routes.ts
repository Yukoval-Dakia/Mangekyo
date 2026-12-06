import {
  commandId,
  factId,
  listActiveFactsByTypes,
  listEffectReceipts,
  readCurrentFactValues,
  recordCompletedEffect,
  type Db,
  type DbTransaction,
  type Json,
  type ReadTransaction,
} from '../../../kernel/src/host-api.ts';
import {
  applyStudioProjectAction,
  buildStudioSummaryMarkdown,
  computeDraftRevisionDiff,
  parseStudioProject,
  recordVoiceHabit,
  type StudioProject,
  type VoiceHabitRecord,
} from '../../../modules/content/views/critique-project.ts';
import {
  buildCraftFirstHelpSlice,
  createSoloFlightSession,
  deriveAutonomyReadiness,
  selectSelfCheckLensItems,
  STUCK_POINT_OPTIONS,
  type SelfCheckFlawInput,
} from '../../../modules/learner/autonomy-fading.ts';
import {
  assertCuriosityWildernessPure,
  CURIOSITY_PURPOSE,
  formatRealityLens,
  manageOpenQuestionCommand,
  openQuestionType,
  parseOpenQuestion,
  selectCuriosityEcho,
  type CuriosityNote,
} from '../../../modules/learner/curiosity-isolation.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import type { RoutePack } from '../core/context.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';

export interface StudioCritiqueRouteDeps {
  readonly db: Db;
}

const STUDIO_OWNER = stableId('studio-critique-v1', studioLearner);
const CURIOSITY_OWNER = stableId('curiosity-wilderness-v1', studioLearner);
const SAMPLE_FLAWS: readonly SelfCheckFlawInput[] = [
  { id: 'unit-1', kind: 'unit', location: '末行结果', promptHint: '先快速核对量纲是否闭合。' },
];

const appendEffect = (tx: DbTransaction, ownerId: string, stepKey: string, label: string, payload: unknown) =>
  tx.withLearnerWrite(tick =>
    recordCompletedEffect(tx, tick, { ownerKind: 'session', ownerId, stepKey, label, input: payload as Json, result: payload as Json }),
  );
const readEffects = async <T>(tx: ReadTransaction, ownerId: string, label: string): Promise<readonly T[]> =>
  [...(await listEffectReceipts(tx, { ownerKind: 'session', ownerId, labels: [label] }))].reverse().map(row => row.result as T);
const optNum = (params: URLSearchParams, key: string) => (params.has(key) ? Number(params.get(key)) : null);
const splitList = (raw: string | null, sep: string) =>
  (raw ?? '')
    .split(sep)
    .map(s => s.trim())
    .filter(Boolean);

async function loadStudioState(tx: ReadTransaction) {
  const [rawProjects, habits] = await Promise.all([
    readEffects<unknown>(tx, STUDIO_OWNER, 'studio-project'),
    readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit'),
  ]);
  const byId = new Map(
    rawProjects.map(raw => {
      const project = parseStudioProject(raw);
      return [project.id, project] as const;
    }),
  );
  const projects = [...byId.values()].map(project => ({
    ...project,
    summaryMarkdown: buildStudioSummaryMarkdown(project),
    latestDiff: project.drafts.length >= 2 ? computeDraftRevisionDiff(project.drafts.at(-2)!, project.drafts.at(-1)!) : null,
  }));
  return { projects, habits };
}

export function createStudioCritiqueRoutePack(deps: StudioCritiqueRouteDeps): RoutePack {
  const host = studioHost(deps.db);
  return kit => {
    kit.get('/api/studio-critique/projects', () => host.snapshot(loadStudioState));
    kit.post(
      '/api/studio-critique/projects',
      input =>
        host.lockedTx(async tx => {
          const nowIso = new Date().toISOString();
          try {
            if (input.op === 'voice_habit') {
              const habits = await readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit');
              const latest = recordVoiceHabit(habits, {
                id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : stableId('habit', nowIso),
                trait: String(input.trait ?? ''),
                guardrailNote: String(input.guardrailNote ?? ''),
                evidenceProjectIds: Array.isArray(input.evidenceProjectIds) ? input.evidenceProjectIds.map(String) : [],
                observedAt: nowIso,
              }).at(-1)!;
              await appendEffect(tx, STUDIO_OWNER, `habit:${latest.id}:${nowIso}`, 'voice-habit', latest);
              return { habit: latest };
            }
            const current = typeof input.id === 'string' ? (await loadStudioState(tx)).projects.find(p => p.id === input.id) : undefined;
            const updated = applyStudioProjectAction(current, input, nowIso, stableId('studio-proj', nowIso, String(input.title ?? '')));
            await appendEffect(tx, STUDIO_OWNER, `proj:${updated.id}:${nowIso}`, 'studio-project', updated);
            return { project: updated };
          } catch (error) {
            if (error instanceof RequestError) throw error;
            throw new RequestError(400, error instanceof Error ? error.message : '作品操作无效。');
          }
        }),
      201,
    );

    kit.get('/api/curiosity/wilderness', (_p, { searchParams: sp }) =>
      host.snapshot(async tx => {
        const notes = await readEffects<CuriosityNote>(tx, CURIOSITY_OWNER, 'curiosity-note');
        const keywords = splitList(sp.get('keywords'), ',');
        const echo = keywords.length
          ? selectCuriosityEcho(notes, { keywords, nowIso: new Date().toISOString(), hoursToNearestExam: optNum(sp, 'hoursToExam') })
          : null;
        return {
          purpose: CURIOSITY_PURPOSE,
          isolatedFromCognition: true,
          notes,
          echo,
          realityLens: formatRealityLens({ concept: sp.get('concept') ?? '', everydayContact: sp.get('contact') }),
        };
      }),
    );
    kit.post(
      '/api/curiosity/wilderness',
      input =>
        host.lockedTx(async tx => {
          const nowIso = new Date().toISOString();
          const note = assertCuriosityWildernessPure({
            ...input,
            id: typeof input.id === 'string' && input.id ? input.id : stableId('curiosity', nowIso),
            createdAt: nowIso,
          });
          await appendEffect(tx, CURIOSITY_OWNER, `note:${note.id}`, 'curiosity-note', note);
          return { note };
        }),
      201,
    );

    kit.get('/api/me/open-questions', () =>
      host.snapshot(async tx => {
        const { rows } = await listActiveFactsByTypes(tx, { types: [openQuestionType], purpose: CURIOSITY_PURPOSE, limit: 20 });
        const values = await readCurrentFactValues(
          tx,
          rows.map(row => row.id),
        );
        return { purpose: CURIOSITY_PURPOSE, questions: values.map(row => ({ id: row.id, ...parseOpenQuestion(row.value) })) };
      }),
    );
    kit.post(
      '/api/me/open-questions',
      async input => {
        const now = new Date().toISOString();
        const id = factId(
          typeof input.id === 'string' && input.id.trim() ? input.id.trim() : stableId('open-q', now, String(input.question ?? '')),
        );
        return host.boundHandler(
          [await studioModule('learner')],
          createStudioCommandHooks(),
        )({
          type: manageOpenQuestionCommand,
          purpose: CURIOSITY_PURPOSE,
          id: commandId(stableId('cmd-open-q', id, now)),
          input: { ...input, id, now },
        });
      },
      201,
    );

    kit.get('/api/learner/autonomy-readiness', async (_p, { searchParams: sp }) => {
      const domain = sp.get('domain') || 'general';
      const streak = Number(sp.get('streak') ?? 0);
      const tactics = splitList(sp.get('tactics'), '|');
      const now = new Date();
      const guard = {
        localHour: optNum(sp, 'hour') ?? now.getHours() + now.getMinutes() / 60,
        hoursToExam: optNum(sp, 'hoursToExam'),
        carePaused: sp.get('carePaused') === '1',
      };
      const decision = deriveAutonomyReadiness(
        {
          domain,
          independentSolveStreak: streak,
          recentIndependentAccuracy: Number(sp.get('accuracy') ?? 0),
          recentAttemptCount: Number(sp.get('attempts') ?? streak),
          craftCardTactics: tactics,
        },
        guard,
        sp.get('override') === 'full_support' ? 'full_support' : 'auto',
      );
      return {
        decision,
        craftFirst: buildCraftFirstHelpSlice(decision, tactics),
        selfCheckLens: selectSelfCheckLensItems(SAMPLE_FLAWS),
        soloFlight: createSoloFlightSession({ domain, durationMinutes: 25, nowIso: now.toISOString(), guard }),
        stuckPointOptions: STUCK_POINT_OPTIONS,
      };
    });
  };
}
