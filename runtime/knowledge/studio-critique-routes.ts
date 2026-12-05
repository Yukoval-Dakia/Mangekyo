import { createHash } from 'node:crypto';
import {
  canonicalJsonString, commandId, factId, listActiveFactsByTypes, readCurrentFactValues,
  type Db, type DbTransaction, type ReadTransaction,
} from '../../kernel/src/host-api.ts';
import {
  applyStudioProjectAction, buildStudioSummaryMarkdown, computeDraftRevisionDiff,
  parseStudioProject, recordVoiceHabit, type StudioProject, type VoiceHabitRecord,
} from '../../modules/content/studio-critique.ts';
import {
  buildCraftFirstHelpSlice, createSoloFlightSession, deriveAutonomyReadiness,
  selectSelfCheckLensItems, STUCK_POINT_OPTIONS, type SelfCheckFlawInput,
} from '../../modules/learner/autonomy-fading.ts';
import {
  assertCuriosityWildernessPure, CURIOSITY_PURPOSE, formatRealityLens, manageOpenQuestionCommand,
  openQuestionType, parseOpenQuestion, selectCuriosityEcho, type CuriosityNote,
} from '../../modules/learner/curiosity-isolation.ts';
import { createStudioCommandHooks } from '../host-core/command-hooks.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../host-core/identity.ts';

export interface StudioCritiqueRouteDeps {
  readonly db: Db;
}

const STUDIO_OWNER = stableId('studio-critique-v1', studioLearner);
const CURIOSITY_OWNER = stableId('curiosity-wilderness-v1', studioLearner);
const sha256 = (value: unknown) => createHash('sha256').update(canonicalJsonString(value)).digest('hex');

async function appendEffect(tx: DbTransaction, ownerId: string, stepKey: string, label: string, payload: unknown) {
  const json = canonicalJsonString(payload);
  await tx.withLearnerWrite(async tick => {
    await tx.query(
      `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, input,
         provider_effect_id, state, result, started_tick, ended_tick, budget_route, reserved_usd_micros, actual_usd_micros)
       VALUES ($1,'session',$2,$3,$4,$5,$6,NULL,'done',$6,$7,$7,NULL,NULL,NULL)
       ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label) DO NOTHING`,
      [tx.learner, ownerId, stepKey, label, sha256(payload), json, String(tick)],
    );
  });
}

async function readEffects<T>(tx: ReadTransaction, ownerId: string, label: string): Promise<readonly T[]> {
  const { rows } = await tx.query<{ result: T }>(
    `SELECT result FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label=$3 ORDER BY started_tick ASC, step_key ASC`,
    [tx.learner, ownerId, label],
  );
  return rows.map(row => row.result);
}

async function loadStudioState(tx: ReadTransaction) {
  const rawProjects = await readEffects<unknown>(tx, STUDIO_OWNER, 'studio-project');
  const byId = new Map<string, StudioProject>();
  for (const raw of rawProjects) {
    const project = parseStudioProject(raw);
    byId.set(project.id, project);
  }
  const habits = await readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit');
  const projects = [...byId.values()].map(project => ({
    ...project,
    summaryMarkdown: buildStudioSummaryMarkdown(project),
    latestDiff: project.drafts.length >= 2
      ? computeDraftRevisionDiff(project.drafts[project.drafts.length - 2]!, project.drafts[project.drafts.length - 1]!)
      : null,
  }));
  return { projects, habits };
}

export function createStudioCritiqueRoutePack(deps: StudioCritiqueRouteDeps): RoutePack {
  const host = studioHost(deps.db);
  return kit => {
    kit.get('/api/studio-critique/projects', () => host.snapshot(tx => loadStudioState(tx)));
    kit.post('/api/studio-critique/projects', input => host.lockedTx(async tx => {
      const nowIso = new Date().toISOString();
      try {
        if (input.op === 'voice_habit') {
          const habits = await readEffects<VoiceHabitRecord>(tx, STUDIO_OWNER, 'voice-habit');
          const next = recordVoiceHabit(habits, {
            id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : stableId('habit', nowIso),
            trait: String(input.trait ?? ''),
            guardrailNote: String(input.guardrailNote ?? ''),
            evidenceProjectIds: Array.isArray(input.evidenceProjectIds) ? input.evidenceProjectIds.map(String) : [],
            observedAt: nowIso,
          });
          const latest = next[next.length - 1]!;
          await appendEffect(tx, STUDIO_OWNER, `habit:${latest.id}:${nowIso}`, 'voice-habit', latest);
          return { habit: latest };
        }
        const state = await loadStudioState(tx);
        const current = typeof input.id === 'string' ? state.projects.find(p => p.id === input.id) : undefined;
        const fallbackId = stableId('studio-proj', nowIso, String(input.title ?? ''));
        const updated = applyStudioProjectAction(current, input, nowIso, fallbackId);
        await appendEffect(tx, STUDIO_OWNER, `proj:${updated.id}:${nowIso}`, 'studio-project', updated);
        return { project: updated };
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(400, error instanceof Error ? error.message : '作品操作无效。');
      }
    }), 201);

    kit.get('/api/curiosity/wilderness', (_p, url) => host.snapshot(async tx => {
      const notes = await readEffects<CuriosityNote>(tx, CURIOSITY_OWNER, 'curiosity-note');
      const kw = (url.searchParams.get('keywords') ?? '').split(',').map(s => s.trim()).filter(Boolean);
      const examH = url.searchParams.has('hoursToExam') ? Number(url.searchParams.get('hoursToExam')) : null;
      const echo = kw.length ? selectCuriosityEcho(notes, { keywords: kw, nowIso: new Date().toISOString(), hoursToNearestExam: examH }) : null;
      const lens = formatRealityLens({ concept: url.searchParams.get('concept') ?? '', everydayContact: url.searchParams.get('contact') });
      return { purpose: CURIOSITY_PURPOSE, isolatedFromCognition: true, notes, echo, realityLens: lens };
    }));
    kit.post('/api/curiosity/wilderness', input => host.lockedTx(async tx => {
      const nowIso = new Date().toISOString();
      const note = assertCuriosityWildernessPure({ ...input, id: typeof input.id === 'string' && input.id ? input.id : stableId('curiosity', nowIso), createdAt: nowIso });
      await appendEffect(tx, CURIOSITY_OWNER, `note:${note.id}`, 'curiosity-note', note);
      return { note };
    }), 201);

    kit.get('/api/me/open-questions', () => host.snapshot(async tx => {
      const { rows } = await listActiveFactsByTypes(tx, { types: [openQuestionType], purpose: CURIOSITY_PURPOSE, limit: 20 });
      const values = await readCurrentFactValues(tx, rows.map(row => row.id));
      return { purpose: CURIOSITY_PURPOSE, questions: values.map(row => ({ id: row.id, ...parseOpenQuestion(row.value) })) };
    }));
    kit.post('/api/me/open-questions', async input => {
      const now = new Date().toISOString();
      const id = typeof input.id === 'string' && input.id.trim() ? factId(input.id.trim()) : factId(stableId('open-q', now, String(input.question ?? '')));
      const handle = host.boundHandler([await studioModule('learner')], createStudioCommandHooks());
      return handle({ type: manageOpenQuestionCommand, purpose: CURIOSITY_PURPOSE, id: commandId(stableId('cmd-open-q', id, now)), input: { ...input, id, now } });
    }, 201);

    kit.get('/api/learner/autonomy-readiness', async (_p, url) => {
      const domain = url.searchParams.get('domain') || 'general';
      const streak = Number(url.searchParams.get('streak') ?? 0);
      const accuracy = Number(url.searchParams.get('accuracy') ?? 0);
      const attempts = Number(url.searchParams.get('attempts') ?? streak);
      const localHour = url.searchParams.has('hour') ? Number(url.searchParams.get('hour')) : new Date().getHours() + new Date().getMinutes() / 60;
      const hoursToExam = url.searchParams.has('hoursToExam') ? Number(url.searchParams.get('hoursToExam')) : null;
      const override = url.searchParams.get('override') === 'full_support' ? 'full_support' : 'auto';
      const tactics = (url.searchParams.get('tactics') ?? '').split('|').map(s => s.trim()).filter(Boolean);
      const guard = { localHour, hoursToExam, carePaused: url.searchParams.get('carePaused') === '1' };
      const decision = deriveAutonomyReadiness({ domain, independentSolveStreak: streak, recentIndependentAccuracy: accuracy, recentAttemptCount: attempts, craftCardTactics: tactics }, guard, override);
      const sampleFlaws: readonly SelfCheckFlawInput[] = [{ id: 'unit-1', kind: 'unit', location: '末行结果', promptHint: '先快速核对量纲是否闭合。' }];
      const soloFlight = createSoloFlightSession({ domain, durationMinutes: 25, nowIso: new Date().toISOString(), guard });
      return { decision, craftFirst: buildCraftFirstHelpSlice(decision, tactics), selfCheckLens: selectSelfCheckLensItems(sampleFlaws), soloFlight, stuckPointOptions: STUCK_POINT_OPTIONS };
    });
  };
}
