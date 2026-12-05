import { createHash } from 'node:crypto';
import { canonicalJsonString, createBusScope, isFactUnavailable, type Db, type FactId, type FactSnapshot } from '../../kernel/src/host-api.ts';
import type { RoutePack } from '../host-core/context.ts';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioLearner, ulidExact } from '../host-core/identity.ts';

export type BusSurfaceKind = 'concept' | 'textbook' | 'classroom' | 'paper' | 'question' | 'material' | 'mistake' | 'action';
export type BusQueryItem = { readonly id: string; readonly kind: BusSurfaceKind; readonly title: string; readonly subtitle: string; readonly href: string; readonly rev?: number | undefined; readonly score: number };
export type BusPreviewResponse =
  | { readonly hidden: true; readonly reason: 'revoked' | 'not_found' }
  | { readonly hidden: false; readonly id: string; readonly kind: BusSurfaceKind; readonly rev: number; readonly title: string; readonly summary: string; readonly href: string; readonly spoilerProtected: boolean; readonly witnesses: readonly { readonly id: string; readonly type: string; readonly rev: number }[]; readonly payload: Record<string, unknown> };

const SPOILER_KEYS = new Set([
  'expected', 'gradingkey', 'grading_key', 'rubric', 'solution', 'solutions',
  'assessment_contract', 'assessmentcontract', 'masterfirst30s', 'master_first_30s',
  'answer', 'answers', 'referenceanswer', 'reference_answer', 'explanation', 'hints', 'hint',
  'hint_ladder', 'hintladder', 'worked_example', 'workedexample', 'verification',
  'tolerance', 'criteria', 'key_points', 'keypoints', 'correct', 'is_correct', 'iscorrect',
  'canonical_answer', 'model_answer', 'grading_notes',
]);
const SPOILER_BLOCK_IDS = new Set(['answer', 'solution', 'solutions', 'hints', 'hint', 'rubric', 'explanation', 'grading', 'worked_example']);
const ORBIT_OWNER = stableId('orbit-salience-v1', studioLearner);
const BUS_FACT_TYPES = ['content.textbookPage', 'content.asset', 'activity.classroom', 'activity.workbookPaper', 'activity.textMaterial', 'companion.mistakeCrystal'] as const;
const QUICK_ACTIONS: readonly (BusQueryItem & { readonly keywords: string })[] = [
  { id: 'action:listen-only', kind: 'action', title: '今天只听不考', subtitle: '切换到只听讲不测验模式', href: '/today?mode=roam', score: 1, keywords: '只听 不考 listen roam' },
  { id: 'action:capture', kind: 'action', title: '发起拍照交入', subtitle: '拍卷、讲义或笔记快速入库', href: '/intake', score: 1, keywords: '拍照 交入 capture photo' },
  { id: 'action:directive', kind: 'action', title: '新建长期嘱托', subtitle: '给学习同伴写一条长期规则', href: '/me/memory?new=directive', score: 1, keywords: '嘱托 规则 directive' },
  { id: 'action:textbooks', kind: 'action', title: '活教材书架', subtitle: '打开个人活教材', href: '/textbooks', score: 1, keywords: '教材 textbook' },
  { id: 'action:classrooms', kind: 'action', title: '近期课堂', subtitle: '进入开课或回看旧课堂', href: '/classroom', score: 1, keywords: '课堂 classroom' },
  { id: 'action:mistakes', kind: 'action', title: '错题复盘', subtitle: '按规律回看错题本', href: '/review', score: 1, keywords: '错题 mistake review' },
  { id: 'action:graph', kind: 'action', title: '知识图谱', subtitle: '查看概念、母题与方法网络', href: '/materials?tab=graph', score: 1, keywords: '图谱 graph 概念' },
];

export function stripSpoilerFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return true;
        const bid = (item as Record<string, unknown>).id;
        return typeof bid !== 'string' || !SPOILER_BLOCK_IDS.has(bid.toLowerCase());
      })
      .map(item => stripSpoilerFields(item)) as T;
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (!SPOILER_KEYS.has(key.toLowerCase())) out[key] = stripSpoilerFields(val);
  }
  return out as T;
}

const str = (v: unknown, max = 140) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

function extractPromptText(raw: Record<string, unknown>): string {
  const direct = str(raw.prompt, 400);
  if (direct) return direct;
  const promptBlockId = typeof raw.promptBlockId === 'string' ? raw.promptBlockId : 'prompt';
  if (Array.isArray(raw.blocks)) {
    for (const b of raw.blocks) {
      if (!b || typeof b !== 'object' || Array.isArray(b)) continue;
      const rec = b as Record<string, unknown>;
      if (rec.id !== promptBlockId && rec.id !== 'prompt') continue;
      const body = rec.body && typeof rec.body === 'object' ? (rec.body as Record<string, unknown>) : null;
      const t = str(body?.text ?? body?.latex, 400);
      if (t) return t;
    }
  }
  return '';
}

function projectFact(fact: FactSnapshot) {
  const rawObj = fact.value && typeof fact.value === 'object' && !Array.isArray(fact.value) ? (fact.value as Record<string, unknown>) : {};
  const id = fact.ref.id;
  const isQuestion = fact.type === 'content.asset' && rawObj.kind === 'question';
  const kind: BusSurfaceKind =
    fact.type === 'content.textbookPage' ? 'textbook' : isQuestion ? 'question'
    : fact.type === 'content.asset' ? 'concept' : fact.type === 'activity.classroom' ? 'classroom'
    : fact.type === 'activity.workbookPaper' ? 'paper' : fact.type === 'companion.mistakeCrystal' ? 'mistake' : 'material';
  const spoilerProtected = isQuestion || kind === 'paper';
  const safe = spoilerProtected
    ? {
        ...(typeof rawObj.kind === 'string' ? { kind: rawObj.kind } : {}),
        ...(str(rawObj.title) ? { title: str(rawObj.title) } : {}),
        ...(str(rawObj.topic) ? { topic: str(rawObj.topic) } : {}),
        ...(extractPromptText(rawObj) ? { prompt: extractPromptText(rawObj) } : {}),
        ...(str(rawObj.summary) ? { summary: str(rawObj.summary) } : {}),
      }
    : stripSpoilerFields(rawObj);
  const title = str(safe.title) || str(safe.topic) || str(safe.prompt) || str(safe.name) || str(safe.label) || kind;
  const summary = str(safe.summary) || str(safe.prompt) || str(safe.excerpt) || str(safe.note) || title;
  const enc = encodeURIComponent(id);
  const href =
    kind === 'textbook' ? `/textbooks/page#textbook=${enc}`
    : kind === 'classroom' ? `/classroom/${enc}`
    : kind === 'paper' ? `/papers/${enc}`
    : kind === 'mistake' ? `/review?focus=${enc}`
    : kind === 'material' ? `/materials/saved/${enc}`
    : `/materials?tab=graph&focus=${enc}`;
  return { id, kind, rev: fact.ref.rev, title, subtitle: summary, summary, href, spoilerProtected, payload: safe };
}

const busActor = { purpose: 'teaching', maySend: () => true, actor: 'learner' as const, defaultPreset: 'preview' as const, presets: new Map([['preview' as const, projectFact]]) };

export function rankBusItems(items: readonly BusQueryItem[], rawQuery: string, limit = 16): BusQueryItem[] {
  const needle = rawQuery.trim().toLowerCase();
  return items
    .map(item => {
      const t = item.title.toLowerCase();
      const boost = !needle ? 0 : t === needle ? 10 : t.startsWith(needle) ? 6 : t.includes(needle) ? 3 : item.subtitle.toLowerCase().includes(needle) ? 1 : item.kind === 'action' ? 2 : -1;
      return { item: { ...item, score: item.score + boost }, boost };
    })
    .filter(e => !needle || e.boost >= 0 || e.item.score > 1)
    .sort((a, b) => b.item.score - a.item.score || a.item.title.localeCompare(b.item.title))
    .slice(0, limit)
    .map(e => e.item);
}

export async function queryBusSurface(db: Db, rawQuery: string, limit = 16) {
  const q = rawQuery.trim().slice(0, 120);
  const needle = q.toLowerCase();
  const actions: BusQueryItem[] = QUICK_ACTIONS
    .filter(a => !needle || `${a.title} ${a.subtitle} ${a.keywords}`.toLowerCase().includes(needle))
    .map(({ keywords: _k, ...item }) => item);
  const res = await db.snapshot({ learner: studioLearner }, tx =>
    createBusScope(tx, busActor).query({ types: [...BUS_FACT_TYPES], ...(q ? { textQuery: q } : {}), limit }),
  );
  const facts: BusQueryItem[] = res.items.map((p, i) => ({
    id: p.id, kind: p.kind, title: p.title, subtitle: p.subtitle, href: p.href, rev: p.rev, score: Math.max(0.1, 2 - i * 0.05),
  }));
  return { query: q, items: rankBusItems([...facts, ...actions], q, limit) };
}

export async function resolveBusPreview(db: Db, rawId: string): Promise<BusPreviewResponse> {
  const id = rawId.trim();
  if (!ulidExact.test(id)) return { hidden: true, reason: 'not_found' };
  try {
    const res = await db.snapshot({ learner: studioLearner }, tx =>
      createBusScope(tx, busActor).resolve([{ id: id as FactId, mode: 'following' }], 'preview', { expandEdges: { hops: 1 } }),
    );
    const first = res.items[0];
    if (!first) return { hidden: true, reason: 'not_found' };
    const witnesses = [...res.witnesses, ...(res.expandedWitnesses ?? [])].map(w => ({ id: w.id, type: w.type, rev: w.rev }));
    return { hidden: false, id: first.id, kind: first.kind, rev: first.rev, title: first.title, summary: first.summary, href: first.href, spoilerProtected: first.spoilerProtected, witnesses, payload: stripSpoilerFields(first.payload) };
  } catch (error) {
    if (isFactUnavailable(error)) return { hidden: true, reason: 'revoked' };
    throw error;
  }
}

export function createBusSurfaceRoutePack(db: Db): RoutePack {
  return kit => {
    kit.get('/api/bus/query', (_p, url) => {
      const parsed = Number(url.searchParams.get('limit'));
      return queryBusSurface(db, url.searchParams.get('q') ?? '', Number.isInteger(parsed) && parsed >= 1 && parsed <= 40 ? parsed : 16);
    });
    kit.get('/api/bus/resolve', (_p, url) => resolveBusPreview(db, url.searchParams.get('id') ?? ''));
    kit.post('/api/bus/orbit-salience', async input => {
      const blockId = str(input.blockId, 80);
      const promptId = str(input.promptId, 80);
      const outcome = input.outcome === 'recalled' || input.outcome === 'shaky' || input.outcome === 'skipped' ? input.outcome : null;
      if (!blockId || !promptId || !outcome) throw new RequestError(400, '自检回执参数不完整。');
      const recordedAt = new Date().toISOString();
      const record = { blockId, promptId, outcome, target: 'cognition@6.1', recordedAt };
      const json = canonicalJsonString(record);
      const digest = createHash('sha256').update(json).digest('hex');
      const stepKey = stableId('orbit', blockId, promptId, recordedAt);
      await db.tx({ learner: studioLearner }, tx =>
        tx.withLearnerWrite(async tick => {
          await tx.query(
            `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, input,
               provider_effect_id, state, result, started_tick, ended_tick, budget_route, reserved_usd_micros, actual_usd_micros)
             VALUES ($1,'session',$2,$3,'orbit-salience',$4,$5,NULL,'done',$5,$6,$6,NULL,NULL,NULL)
             ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label) DO NOTHING`,
            [tx.learner, ORBIT_OWNER, stepKey, digest, json, String(tick)],
          );
        }),
      );
      return { ok: true, ...record };
    });
  };
}
