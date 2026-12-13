import { useContext, useEffect, useState } from 'react';
import { api, apiPost, formatLearnerError, issueGraphQuickPaper, type FeynmanTurnMetaWire, type Turn } from './api';
import { normalizeKnowledgeGraphResponse } from './knowledge-graph/normalize';
import { navigateSpa } from './shared/safe-navigation';
import { CarePauseContext } from './shell/care-pause';
import { openDeskLens, type TeachingAnchor } from './shell/desk-lens-events';
import { link, type Page } from './textbook/contract';
import { submissionId, triggerNearMissVerify } from './workbook-v2/api';
import { Button, useLiveResource } from './ui';
import { defineWindowEvent } from './ui/event-bus';
import './workbook-v2/workbook-v2.css';

type Round = FeynmanTurnMetaWire['round'];
const steps = [
  { round: 1, phase: 'paraphrase', label: '① 复述抓前提' },
  { round: 2, phase: 'counterexample', label: '② 反例考验' },
  { round: 3, phase: 'boundary_repair', label: '③ 边界修补' },
  { round: 4, phase: 'independent_check', label: '④ 独立验真' },
] as const;

export function buildFeynmanPhaseSteps(round: Round) {
  return steps.map(step => ({
    ...step, spoilerGuarded: true, status: step.round < round ? 'done' : step.round === round ? 'current' : 'upcoming',
  }));
}

export const lensFeynman = defineWindowEvent<FeynmanTurnMetaWire | undefined>('mangekyo:lens-feynman');

export function useLensFeynman(selected: boolean) {
  const [meta, setMeta] = useState<FeynmanTurnMetaWire>();
  useEffect(() => {
    if (!selected) return;
    const update = (e: Event) => setMeta((e as CustomEvent<FeynmanTurnMetaWire | undefined>).detail);
    window.addEventListener(lensFeynman.name, update);
    return () => {
      window.removeEventListener(lensFeynman.name, update);
      setMeta(undefined);
    };
  }, [selected]);
  return meta;
}

export function FeynmanRibbon({ feynman }: { feynman?: FeynmanTurnMetaWire | undefined }) {
  if (!feynman?.active) return null;
  const label = `费曼反驳第 ${feynman.round}/4 轮，讲解不计掌握度`;
  return (
    <ol className="wbv2-feynman-steps" aria-label={label} aria-live="polite">
      {buildFeynmanPhaseSteps(feynman.round).map(step => (
        <li key={step.phase} data-status={step.status} aria-current={step.phase === feynman.phase ? 'step' : undefined}>
          {step.label}
        </li>
      ))}
    </ol>
  );
}

type Alignment = { campaignArc: { phase: string; daysToExam?: number | null; policy?: { calmShield?: boolean } } };

export function useFeynmanInvites(enabled = true) {
  const paused = useContext(CarePauseContext).active;
  const options = { enabled: enabled && !paused, refreshOnFocus: true, keepStaleOnError: false };
  const care = useLiveResource<{ pause: { active: boolean } }>({ ...options, path: '/care/support' });
  const arc = useLiveResource<Alignment>({ ...options, path: '/strategic/alignment' }).data?.campaignArc;
  return enabled && care.data?.pause?.active === false && Boolean(arc) && !arc?.policy?.calmShield &&
    arc?.phase !== 'pre_exam_48h' && (arc?.daysToExam == null || arc.daysToExam > 2 || arc.daysToExam < 0);
}

export const feynmanSeedPrompt = (title: string) =>
  `我给你讲一遍「${title.replace(/[「」\n]/g, '')}」的思路，请先复述，再追问我一个隐藏前提。`;

export function QuietFeynmanInvite({ title, source, suppressed, excerpt, anchor }: {
  anchor?: TeachingAnchor | undefined;
  title: string; source: 'correction' | 'textbook'; suppressed?: boolean; excerpt?: string | undefined;
}) {
  const allowed = useFeynmanInvites(!suppressed);
  if (!allowed) return null;
  return (
    <Button variant="text" size="sm" data-feynman-invite={source} onClick={() =>
      openDeskLens('companion', {
        title, conceptTitle: title, prompt: feynmanSeedPrompt(title), anchorText: excerpt, teachingAnchor: anchor,
      })
    }>用自己的话讲给同伴听</Button>
  );
}

type ShelfPage = Pick<Page, 'id' | 'title'> & { linkedConceptTitles?: string[] };
type Context = { turns: readonly Turn[]; pageId?: string | undefined; anchor?: TeachingAnchor | undefined };

export function feynmanCore(page: Page) {
  return page.elastic?.blocks?.find(b => b.derivationOrigin === 'canonical_root')?.blockId ??
    page.linkedConcepts?.find(c => c.blockId)?.blockId ??
    page.blocks.find(b => b.body.kind === 'text' && !b.body.text.includes('[pin:') && !b.body.text.startsWith('#'))?.id;
}

function learnerContext(turns: readonly Turn[]) {
  const start = turns.findLastIndex(t => t.feynman?.round === 1);
  return turns.slice(Math.max(start, 0)).map(t => t.answer).join('\n');
}

function uniqueTitle<T extends { title: string }>(items: readonly T[], text: string) {
  const matches = items.filter(item => item.title.length > 1 && text.includes(item.title));
  return matches.length === 1 ? matches[0] : undefined;
}

async function resolvePage({ turns, pageId, anchor }: Context) {
  const id = anchor?.kind === 'page' ? anchor.pageId : pageId;
  if (id) return api<Page>('/textbooks/' + encodeURIComponent(id), { cache: 'no-store' });
  const context = learnerContext(turns);
  const { pages } = await api<{ pages: ShelfPage[] }>('/textbooks?shelf=1');
  const named = pages.filter(p => context.includes(`「${p.title}」`));
  const page = named.length === 1 ? named[0] :
    uniqueTitle(pages, context) ?? uniqueTitle(pages.flatMap(p =>
      (p.linkedConceptTitles ?? []).map(title => ({ title, id: p.id }))), context);
  if (!page) return;
  return api<Page>('/textbooks/' + encodeURIComponent(page.id), { cache: 'no-store' });
}

const checkPrompt = '结束我来教同伴，请给我一道换壳的独立迁移题，只给题目，不附答案、解法或提示。等我独立作答后再核对，讲解本身不计掌握度。';

export function FeynmanClosureActions({ turns, pageId, anchor, onCheck }: Context & { onCheck: (prompt: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [href, setHref] = useState('');
  const current = turns.at(-1);
  const meta = current?.feynman;
  const quote = meta?.distilledLearnerQuote;
  if (!meta?.active || meta.round < 3 || !meta.defensePassed || !meta.blocksSpoiler) return null;

  async function actOnReply(action: 'pin' | 'check') {
    setBusy(true);
    setNotice('');
    try {
      const context = learnerContext(turns);
      if (action === 'check' && anchor?.kind === 'question') {
        const result = await triggerNearMissVerify(anchor.paperId, anchor.itemId, { requestId: submissionId() });
        if (result.source === 'variant_pool') return navigateSpa('/papers/' + encodeURIComponent(result.paperId));
        return onCheck(checkPrompt);
      }
      const page = await resolvePage({ turns, pageId, anchor });
      const concepts = page?.linkedConcepts ?? [];
      const anchored = anchor?.kind === 'page' ? anchor : undefined;
      const linked = concepts.find(c => anchored && c.blockId === anchored.blockId) ??
        uniqueTitle(concepts, context) ?? (concepts.length === 1 ? concepts[0] : undefined);
      if (action === 'check') {
        const node = linked ?? uniqueTitle(normalizeKnowledgeGraphResponse(await api('/knowledge/graph')).nodes, context);
        if (node) {
          const paper = await issueGraphQuickPaper(node.id, { count: 1, durationMinutes: 3 });
          if (paper.kind === 'paper' && paper.questionCount === 1) {
            navigateSpa(paper.href);
            return;
          }
        }
        onCheck(checkPrompt);
        return;
      }
      const blockId = anchored?.blockId ?? linked?.blockId ?? (page && feynmanCore(page));
      if (!quote || !page || !blockId || !current?.turnId) {
        setNotice('还没有找到唯一对应的教材段落。可以从教材页发起讲解。');
        return;
      }
      const result = await apiPost<{ proposalId: string }>(`/textbooks/${encodeURIComponent(page.id)}/thought-pin`, {
        requestId: current.turnId, blockId, quote, expectedRev: anchored?.rev ?? page.rev,
      });
      if (!result.proposalId) throw new Error('暂时无法确认教材提议。');
      setHref('/textbooks/page' + link({ id: page.id, block: blockId }));
    } catch (error) {
      setNotice(formatLearnerError(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="wbv2-feynman-closure">
      <Button variant="tonal" size="sm" disabled={busy} onClick={() => void actOnReply('check')}>顺手做 1 道换壳独立验真</Button>
      {href ? <a href={href}>原话已提交，去教材审阅</a> : quote ? (
        <Button variant="outlined" size="sm" disabled={busy} onClick={() => void actOnReply('pin')}>把这句原话钉进活教材</Button>
      ) : null}
      {notice && <span role="status">{notice}</span>}
    </div>
  );
}
