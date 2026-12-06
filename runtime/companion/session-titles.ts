import { createHash } from 'node:crypto';
import { runStructuredSkill, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import type { Db } from '../../kernel/src/host-api.ts';
import { studioLearner } from '../host-core/identity.ts';
import { loadSettings } from '../host-core/settings.ts';

export const SESSION_TITLE_STEP_KEY = 'session-title:v1';
export const SESSION_TITLE_LABEL = 'companion:session-title';

type TitleInput = {
  readonly question: string;
  readonly reply?: string | undefined;
};

const MAX_TITLE_CHARS = 28;
const MAX_CONCURRENT_TITLES = 3;
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

const inFlight = new Set<string>();
const failedAt = new Map<string, number>();

export function sanitizeConversationTitle(raw: string): string {
  const firstLine = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*(?:标题|对话标题|title)\s*[:：]\s*/i, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const cleaned = firstLine
    .replace(/^[「『"“'‘《【\[\(（\-\s•·\d.、]+/, '')
    .replace(/[」』"”'’》】\]\)）\s。！？.!?,，；;：:]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2) return '';
  return cleaned.length > MAX_TITLE_CHARS ? cleaned.slice(0, MAX_TITLE_CHARS) : cleaned;
}

/** 标题生成完成前的临时清理文案，去除系统注入的【引用学习项】等前缀。 */
export function fallbackConversationTitle(rawAnswer: string): string {
  const stripped = rawAnswer
    .replace(/^(\s*(?:【[^】\n]{1,60}】|\[[^\]]{1,40}\])\s*)+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = stripped || rawAnswer.replace(/\s+/g, ' ').trim();
  return base.length > 36 ? `${base.slice(0, 36)}…` : base;
}

export const conversationTitleSkill: StructuredSkillSpec<TitleInput, string> = {
  id: 'companion/session-title',
  mode: 'background_light',
  maxTokens: 512,
  temperature: 0.2,
  autoRepairRounds: 0,
  buildPrompt({ question, reply }) {
    const parts = [`学习者首条提问：\n${question.slice(0, 800)}`];
    if (reply?.trim()) {
      parts.push(`同伴回复摘录：\n${reply.slice(0, 500)}`);
    }
    return [
      {
        role: 'system',
        content: [
          '你是学习助手的对话命名器。',
          '请根据学习者的提问与同伴回复，生成一个简短、自然、具体的中文对话标题。',
          '要求：',
          '1. 6 到 16 个汉字为宜（最多 24 字），准确点出核心知识点、题目主题或困惑点；',
          '2. 彻底忽略「引用学习项」「换个视角看」「活动：我来教同伴」等系统前缀；',
          '3. 不要加引号、书名号、序号或末尾句号；',
          '4. 仅输出 JSON 对象：{"title":"你的标题"}。',
        ].join('\n'),
      },
      { role: 'user', content: parts.join('\n\n') },
    ];
  },
  parse(extracted, rawText) {
    const candidate = typeof extracted.title === 'string' ? extracted.title : rawText;
    const cleaned = sanitizeConversationTitle(candidate);
    if (!cleaned) throw new Error('Generated conversation title is empty');
    return cleaned;
  },
};

export async function generateAndStoreSessionTitle(
  db: Db,
  input: { readonly sessionId: string; readonly question: string; readonly reply?: string | undefined },
): Promise<string | null> {
  const settings = await loadSettings('background').catch(() => null);
  if (!settings?.baseUrl) return null;
  const result = await runStructuredSkill(
    conversationTitleSkill,
    { question: input.question, ...(input.reply ? { reply: input.reply } : {}) },
    {
      provider: {
        baseUrl: settings.baseUrl,
        ...(settings.apiKey ? { apiKey: settings.apiKey } : {}),
        protocol: settings.protocol,
        model: settings.model,
        reasoningEffort: settings.reasoningEffort,
        ...(settings.capabilities ? { capabilities: settings.capabilities } : {}),
      },
      timeoutMs: 25_000,
    },
  );
  const title = sanitizeConversationTitle(result.output);
  if (!title) return null;
  const digest = createHash('sha256')
    .update(`${input.sessionId}:${input.question.slice(0, 400)}`)
    .digest('hex')
    .slice(0, 32);
  await db.query(
    `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, state, result, started_tick, ended_tick)
     SELECT id, 'session', $2, $3, $4, $5, 'done', jsonb_build_object('title', $6::text), clock, clock
       FROM learners WHERE id = $1
     ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label)
     DO UPDATE SET result = EXCLUDED.result, state = 'done', ended_tick = EXCLUDED.ended_tick`,
    [studioLearner, input.sessionId, SESSION_TITLE_STEP_KEY, SESSION_TITLE_LABEL, digest, title],
  );
  return title;
}

/** 非阻塞后台生成对话标题：自动去重、限流与失败冷却，不影响主对话与列表响应。 */
export function scheduleSessionTitle(
  db: Db,
  input: { readonly sessionId: string; readonly question: string; readonly reply?: string | undefined },
): void {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') return;
  const q = input.question.trim();
  if (!q || inFlight.has(input.sessionId) || inFlight.size >= MAX_CONCURRENT_TITLES) return;
  const lastFail = failedAt.get(input.sessionId);
  if (lastFail !== undefined && Date.now() - lastFail < FAILURE_COOLDOWN_MS) return;

  inFlight.add(input.sessionId);
  void generateAndStoreSessionTitle(db, input)
    .then((saved) => {
      if (!saved) failedAt.set(input.sessionId, Date.now());
      else failedAt.delete(input.sessionId);
    })
    .catch(() => {
      failedAt.set(input.sessionId, Date.now());
    })
    .finally(() => {
      inFlight.delete(input.sessionId);
    });
}
