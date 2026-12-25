import { runStructuredSkill, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { turnTask } from '@mangekyo/executor-llm-transport/routes';
import { isRecord, readAvailable, readEffectiveDerivation, type Db, type ExternalSourceCheck,
  type ReadTransaction } from '@mangekyo/kernel/host-api';
import { studyTurn } from '@mangekyo/module-activity/views/turn-values';
import { stripCitationsText } from '@mangekyo/presentation-runtime/inline-citations';
import { companionMarkdown } from '@mangekyo/presentation-runtime/mkx';
import { evaluateCrisisSupport } from '@mangekyo/teaching/crisis-support';
import { inlineGlossPrompt } from '@mangekyo/teaching/teaching-skills';
import { sealedAssessment } from '../classroom-workbook/sealed-practice.ts';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { authorizedFetchChannel, endpointDigest, endpointFactId, RequestError } from '../core/endpoint-kit.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { sameRoute, workspaceGrantChecker } from '../core/harness.ts';
import { slotType, studioHost, studioLearner } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import { readTeachingTurn } from '../core/reading.ts';
import { loadSettings } from '../core/settings.ts';
import { verifiedCompanionTurnInputs } from '../knowledge/companion-turn-reads.ts';
import { teachingResultAuthority } from '../knowledge/source-read.ts';

type Gloss = { term: string; context: string; previous?: string; question?: string };
const maxMarkdownLength = 512;
const glossSkill: StructuredSkillSpec<Gloss, string> = {
  id: 'companion/inline-gloss', mode: 'foreground', maxTokens: 1024, autoRepairRounds: 0, retryOnTruncated: false,
  buildPrompt: input => [
    { role: 'system', content: inlineGlossPrompt },
    { role: 'user', content: JSON.stringify(input) },
  ],
  extractObject: text => ({ explanation: text.trim() }),
  parse({ explanation }) {
    if (typeof explanation !== 'string' || !explanation || explanation.length > maxMarkdownLength) throw Error('invalid_gloss');
    return explanation;
  },
};

const unavailable = () => new RequestError(409, '原回答或授权已变化，请重新打开对话。');
const invalid = () => new RequestError(400, '请在同一段回答中选择一个词或短句。');

function excerpt(message: string, term: string, occurrence: number) {
  const text = stripCitationsText(companionMarkdown(message))
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/(\${1,2})([^$]+)\1|\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|(`{1,3}|\*{1,3}|~~|(?<!\w)_{1,3})(\S[^\n]*?)\5/g,
      (_, _dollar, math, inline, display, _marker, span) => (math ?? inline ?? display ?? span).trim())
    .replace(/\s+/g, ' ');
  let at = -term.length;
  for (let i = 0; i <= occurrence; i++) {
    at = text.indexOf(term, at + term.length);
    if (at < 0) throw invalid();
  }
  const end = at + term.length;
  return text.slice(Math.max(0, at - 140), at) + '【' + term + '】' + text.slice(end, end + 140);
}

export async function explainSelection(db: Db, session: string, input: Record<string, unknown>, signal: AbortSignal) {
  const id = endpointFactId(input.turnId, '原回答', 'turnId');
  const { term, occurrence = 0, question, previous, version } = input;
  if (typeof term !== 'string' || !term.trim() || term.length > 100 || typeof occurrence !== 'number' ||
    !Number.isSafeInteger(occurrence) || occurrence < 0) throw invalid();
  const selection = { term, occurrence };
  let follow;
  if (question !== undefined || previous !== undefined) {
    if (typeof question !== 'string' || !question.trim() || question.length > 160 ||
      typeof previous !== 'string' || !previous.trim() || previous.length > maxMarkdownLength || !version) throw invalid();
    if (evaluateCrisisSupport(question)) throw new RequestError(400, '请在主对话中寻求支持。');
    follow = { question, previous };
  }

  const scope = externalSourceReadScope(db, studioLearner, { signal });
  async function read(tx: ReadTransaction, check: ExternalSourceCheck) {
    const target = await readAvailable(() => readTeachingTurn(tx, id));
    if (!target) throw unavailable();
    const turn = studyTurn(target.value);
    if (turn.sessionId !== session || turn.turnOnly || turn.attachment?.exploration) throw unavailable();
    const origin = turn.parentId ? await readAvailable(() => readTeachingTurn(tx, session)) : target;
    if (!origin) throw unavailable();
    const first = studyTurn(origin.value);
    if (first.turnOnly || first.attachment?.exploration || first.sessionId !== session) throw unavailable();
    const provider = await loadSettings(turnTask(turn.caseId, first.attachment?.mode === 'prepare'));
    if (!sameRoute(turn, provider) || (await readCarePauseStatus(tx)).active) throw unavailable();
    const row = await readEffectiveDerivation(tx, { slotType, slotKey: id, requireCurrent: true });
    const value = row?.value;
    if (!row || !isRecord(value) || typeof value.message !== 'string' || value.studyKit || value.carePause ||
      value.action !== 'companion_reply' || value.completion === 'receipts_only' || value.endReason) throw unavailable();
    const held = await listMemoryHolds(tx);
    if (held.has(id) || held.has(session)) throw unavailable();
    const inputs = await verifiedCompanionTurnInputs(tx, id, row.id, held);
    if (!inputs) throw unavailable();
    const authority = await teachingResultAuthority(tx, id, turn, row.manifest, workspaceGrantChecker(), check, first);
    if (authority.state !== 'authorized') throw unavailable();
    if (await sealedAssessment(tx, [session, ...inputs.map(i => i.id)]))
      throw new RequestError(403, '请先完成这道题，再查看解释。');
    const context = excerpt(value.message, selection.term, selection.occurrence);
    return { provider, context, stamp: endpointDigest([row.id, id, selection]) };
  }

  const source = await scope.read(read);
  if (version !== undefined && version !== source.stamp) throw unavailable();
  if (!follow && version) return { version };
  const channel = authorizedFetchChannel(studioHost(db), async tx => {
    const live = await read(tx, scope.check(tx));
    if (live.stamp !== source.stamp || live.provider.apiKey !== source.provider.apiKey) throw unavailable();
  }, signal);
  const prompt = { term, context: source.context, ...follow };
  const result = await runStructuredSkill(glossSkill, prompt, {
    provider: source.provider, ...channel, timeoutMs: 25_000, maxRetries: 0,
  }).catch(() => {
    channel.signal.throwIfAborted();
    throw new RequestError(503, '暂时没查到解释，请重试。');
  });
  signal.throwIfAborted();
  const fresh = externalSourceReadScope(db, studioLearner, { signal });
  if ((await fresh.read(read)).stamp !== source.stamp) throw unavailable();
  return { version: source.stamp, explanation: result.output };
}
