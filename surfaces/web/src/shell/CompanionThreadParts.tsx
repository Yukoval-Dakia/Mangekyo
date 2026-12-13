import {
  companionMarkdown, splitCompanionTurn, stripMkxToFallback, stripPendingSymTail, type InterleavedArtifactRef,
} from '@mangekyo/presentation-runtime';
import { memo, useContext, useMemo, type ReactNode } from 'react';
import { isCarePauseTurn, type Turn } from '../api';
import type { useConversation } from '../conversation';
import { Mark } from '../icons';
import { Message, ReadReply } from '../message';
import { RelationReceipt } from '../relation-receipt';
import { SpeechReadAloudButton } from '../shared/SpeechControls';
import { PageWriteReceipt } from '../textbook/PageWriteReceipt';
import { StudyCards } from '../study-tools';
import { MkxBlock } from '../presentation/mkx/MkxBlock';
import { useVisualMode } from '../presentation/visual-mode';
import { ArtifactView } from '../presentation/ArtifactView';
import { PageDocStateProvider } from '../presentation/page-doc-state.ts';
import { isPracticeMount, TurnArtifacts, type ApplySnapshot } from '../presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import type { LiveArtifactPreview } from '../stream-delta';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps';
import { stripCitationsText } from './inline-citations';
import { CompanionWriteReceipt, TurnConsentControl } from './turn-receipts';

type RenderableArtifactSlot = InterleavedArtifactRef & (
  | { readonly kind: 'mounts'; readonly mounts: ArtifactSnapshotV1[] }
  | { readonly kind: 'preview'; readonly preview: LiveArtifactPreview }
);

function buildMountSlots(mounts: readonly ArtifactSnapshotV1[]): RenderableArtifactSlot[] {
  const slots: RenderableArtifactSlot[] = [];
  const drawings = new Map<string, ArtifactSnapshotV1[]>();
  const used = new Set<string>();
  const uniqueKey = (preferred: string, fallback: string) => {
    const base = preferred || fallback;
    const chosen = used.has(base) ? `${base}:${fallback}` : base;
    used.add(chosen);
    return chosen;
  };
  for (const m of mounts) {
    const drawingId = m.view.version === 1 && 'drawingId' in m.view ? m.view.drawingId : undefined;
    if (drawingId && !isPracticeMount(m)) {
      const group = drawings.get(drawingId);
      if (group) { group.push(m); continue; }
      const list = [m];
      drawings.set(drawingId, list);
      slots.push({
        kind: 'mounts', key: uniqueKey(`draw:${drawingId}`, m.mountId),
        matchIds: [drawingId, m.view.id, m.mountId], isPractice: false, mounts: list,
      });
    } else {
      slots.push({
        kind: 'mounts', key: uniqueKey(m.view.id, m.mountId),
        matchIds: [m.mountId, m.view.id], isPractice: isPracticeMount(m), mounts: [m],
      });
    }
  }
  return slots;
}

export function InterleavedTurnBody({
  message, mounts, previews, streaming, applySnapshot, live, sessionId, onNavigate,
}: {
  message: string; mounts: readonly ArtifactSnapshotV1[]; previews?: readonly LiveArtifactPreview[] | undefined;
  streaming?: boolean | undefined; applySnapshot?: ApplySnapshot | undefined; live: boolean;
  sessionId?: string | undefined; onNavigate?: ((href: string) => void) | undefined;
}) {
  const slots = buildMountSlots(mounts);
  const usedKeys = new Set(slots.map(s => s.key));
  const coveredViewIds = new Set(mounts.map(m => m.view.id));
  for (const preview of previews ?? []) {
    if (preview.view.id !== 'streaming-preview' && coveredViewIds.has(preview.view.id)) continue;
    const base = preview.view.id !== 'streaming-preview' ? preview.view.id : preview.id;
    const key = usedKeys.has(base) ? `${base}:${preview.id}` : base;
    usedKeys.add(key);
    slots.push({ kind: 'preview', key, matchIds: [preview.id, preview.view.id], isPractice: false, preview });
  }
  const readReply = useContext(ReadReply);
  const byKey = new Map(slots.map(s => [s.key, s]));
  const simple = useVisualMode() === 'simple';
  const visible = streaming ? stripPendingSymTail(message) : message;
  const segments = splitCompanionTurn(simple ? stripMkxToFallback(visible) : visible, slots, streaming);
  let lastTextIdx = -1;
  for (const [i, segment] of segments.entries()) {
    if (segment.kind === 'text') lastTextIdx = i;
    if (segment.kind === 'mkx') lastTextIdx = -1;
  }
  const fullSpokenText = useMemo(
    () => (!streaming && readReply ? stripCitationsText(companionMarkdown(message)).trim() : ''),
    [streaming, readReply, message],
  );
  return (
    <PageDocStateProvider scopeId={`turn:${sessionId ?? 'local'}`}>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          return (
            <Message
              key={`t:${idx}`} text={seg.text} streaming={Boolean(streaming && idx === lastTextIdx)}
              hideReadAloud onNavigate={onNavigate}
            />
          );
        }
        if (seg.kind === 'mkx') {
          return <MkxBlock key={`mkx:${idx}`} {...seg} streaming={Boolean(streaming && !seg.closed)} />;
        }
        const slot = byKey.get(seg.key);
        if (!slot) return null;
        if (slot.kind === 'mounts') return <TurnArtifacts key={slot.key} mounts={slot.mounts} apply={applySnapshot} live={live} />;
        const safeMountId = `preview_${slot.preview.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`;
        return (
          <div key={slot.key} className="turn-artifact turn-artifact--demo turn-artifact--streaming" aria-live="polite">
            <ArtifactView
              view={{ ...slot.preview.view, streamingState: slot.preview.view.streamingState ?? 'streaming' }}
              mount={{ mountId: safeMountId, stateRev: 0 }} sessionId={sessionId} readOnly={false} onAction={() => {}}
            />
          </div>
        );
      })}
      {fullSpokenText && <div className="companion-turn-audio"><SpeechReadAloudButton text={fullSpokenText} /></div>}
    </PageDocStateProvider>
  );
}

export function TurnWriteReceipts({ turn }: { turn: Turn }) {
  if (!turn.writes?.length) return null;
  return (
    <ul className="read-list" aria-label="已保存的学习记录">
      {turn.writes.map(item =>
        item.relation ? (
          <RelationReceipt
            key={'relation:' + (item.relation.status === 'proposed' ? item.relation.proposalId : `${item.id}:${item.rev}`)}
            id={item.id} rev={item.rev} relation={item.relation}
          />
        ) : item.page ? (
          <PageWriteReceipt
            key={item.page.status === 'proposed' ? item.page.proposalId : `${item.id}:${item.rev}`}
            id={item.id} rev={item.rev} title={item.title} page={item.page}
          />
        ) : <CompanionWriteReceipt key={`${item.id}:${item.rev}`} item={item} />,
      )}
    </ul>
  );
}

export type ThreadVariant = 'page' | 'drawer';

const THREAD_CLASSES: Record<ThreadVariant, Record<'turn' | 'user' | 'reply', string>> = {
  drawer: { turn: 'drawer-turn', user: 'companion-drawer-user', reply: 'companion-drawer-reply' },
  page: { turn: 'turn', user: 'learner-message', reply: 'companion-turn' },
};
export const threadClass = (variant: ThreadVariant, part: 'turn' | 'user' | 'reply') => THREAD_CLASSES[variant][part];

const PIVOT_PROMPT_RE = /^【(换个视角看|微支架|温和止损|概念偏差)[^】]*】([^\n]*)(?:\n([\s\S]*))?$/;
const QUOTE_HEADER_RE = /^【引用(?:学习项|当前页面)：([^】]+)】\n([\s\S]*)$/;
const FEYNMAN_PROMPT_RE = /^\[活动：我来教同伴\]\n([\s\S]*)$/;

export function formatUserBubbleText(raw: string): { readonly badge?: string; readonly text: string } {
  const trimmed = raw.trim();
  const feynman = FEYNMAN_PROMPT_RE.exec(trimmed);
  if (feynman) {
    const rest = feynman[1]!.replace(/^我想用自己的话把「([^」]+)」的思路讲给你听，请按四轮费曼反驳协议[^\n]*\n?/, '用自己的话讲「$1」\n').trim();
    return { badge: '我来教同伴', text: rest || '我来用自己的话讲给你听' };
  }
  const pivot = PIVOT_PROMPT_RE.exec(trimmed);
  if (pivot) {
    const [, kind, head = '', rest = ''] = pivot;
    const topic = /「([^」]+)」/.exec(head)?.[1];
    const idea = /(?:^|\n)我目前的思路：([^\n]+)/.exec(rest)?.[1]?.trim();
    const summary =
      kind === '换个视角看' ? (topic ? `想换个视角理解「${topic}」` : '想换个角度看这道题')
        : kind === '微支架' ? (topic ? `在「${topic}」这一步需要一点提示` : '需要这一步的思路提示')
        : kind === '温和止损' ? (topic ? `先看清「${topic}」的关键思路` : '先看清这道题的关键思路')
        : (topic ? `请帮我拆解「${topic}」的概念卡点` : '请帮我拆解这个概念卡点');
    return { badge: kind!, text: idea ? `${summary}\n我的思路：${idea}` : summary };
  }
  const quote = QUOTE_HEADER_RE.exec(trimmed);
  if (quote) {
    const [, title, body = ''] = quote;
    const split = body.split('\n\n');
    const userNote = split.length > 1 ? split.slice(1).join('\n\n').trim() : '';
    const snippet = split[0]!.replace(/^主题：[^\n]*\n?/, '').trim();
    const text = userNote || (snippet.length > 140 ? `${snippet.slice(0, 140)}…` : snippet) || title!;
    return { badge: `引用 · ${title!.trim()}`, text };
  }
  return { text: trimmed };
}

function UserTurnBubble({ variant, text }: { variant: ThreadVariant; text?: string | undefined }) {
  if (!text) return null;
  const formatted = formatUserBubbleText(text);
  if (variant === 'drawer') {
    return (
      <div className={threadClass(variant, 'user')}>
        {formatted.badge && <span className="learner-message-badge">{formatted.badge}</span>}
        <p>{formatted.text}</p>
      </div>
    );
  }
  return (
    <div className={threadClass(variant, 'user')}>
      <span>你{formatted.badge ? ` · ${formatted.badge}` : ''}</span>
      <p>{formatted.text}</p>
    </div>
  );
}

/** One completed turn in either Companion surface. */
export const ThreadTurn = memo(function ThreadTurn({
  variant, turn, sessionId, materialId, mounts, applySnapshot, reload, onNavigate, discuss, footer,
}: {
  variant: ThreadVariant; turn: Turn; sessionId?: string | undefined; materialId?: string | undefined;
  mounts: readonly ArtifactSnapshotV1[]; applySnapshot: ApplySnapshot; reload: () => void;
  onNavigate?: ((href: string) => void) | undefined; discuss?: ((question: string, answer: string) => void) | undefined;
  footer?: ReactNode;
}) {
  const carePause = isCarePauseTurn(turn);
  return (
    <li className={threadClass(variant, 'turn')}>
      <UserTurnBubble variant={variant} text={turn.answer} />
      <article className={threadClass(variant, 'reply')}>
        {variant === 'page' && carePause && <header className="turn-heading"><Mark /><span>安全支持</span></header>}
        {carePause ? (
          <>
            {turn.message && <Message text={turn.message} onNavigate={onNavigate} />}
            {mounts.length > 0 && <TurnArtifacts mounts={[...mounts]} apply={applySnapshot} live={false} />}
          </>
        ) : (
          <InterleavedTurnBody
            message={turn.message ?? ''} mounts={mounts} applySnapshot={applySnapshot}
            live={false} sessionId={sessionId} onNavigate={onNavigate}
          />
        )}
        {!!turn.writes?.length && <TurnWriteReceipts turn={turn} />}
        {turn.recall && sessionId && <StudyCards kit={turn.recall} sessionId={sessionId} materialId={materialId} discuss={discuss} />}
        {!carePause && (
          <TurnFootnote
            turn={turn} onNavigate={onNavigate}
            extra={turn.turnId && turn.backgroundUnderstanding
              ? <TurnConsentControl turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload} /> : undefined}
          />
        )}
        {footer}
      </article>
    </li>
  );
});

/** Pending (streaming) turn shared by both surfaces. */
export function PendingThreadTurn({
  variant, chat, progress, pendingMounts, steers, onNavigate,
}: {
  variant: ThreadVariant; chat: ReturnType<typeof useConversation>; progress: string;
  pendingMounts: readonly ArtifactSnapshotV1[]; steers?: readonly { readonly id: string; readonly text: string }[] | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  return (
    <li className={threadClass(variant, 'turn')} key={chat.session?.status === 'pending' ? chat.session.currentTurnId : 'sending'}>
      <UserTurnBubble variant={variant} text={chat.sendingAnswer || chat.session?.pendingAnswer} />
      <article className={threadClass(variant, 'reply')}>
        <AgentThinkingSteps chat={chat} progress={progress} />
        {!!steers?.length && (
          <div className="companion-steer-feed" role="status" aria-label="已发出的中途插话">
            {steers.map(item => <p key={item.id} className="companion-steer-note"><strong>中途插话已送达：</strong>{item.text}</p>)}
          </div>
        )}
        <InterleavedTurnBody
          message={chat.streamingReply ?? ''} mounts={pendingMounts} previews={chat.liveArtifactPreviews}
          streaming applySnapshot={chat.applySnapshot} live sessionId={chat.sessionId ?? undefined} onNavigate={onNavigate}
        />
      </article>
    </li>
  );
}

/** Group artifact mounts by turn id (identical logic previously in both surfaces). */
export function mountsByTurn(mounts: readonly ArtifactSnapshotV1[] | undefined): Map<string, ArtifactSnapshotV1[]> {
  const map = new Map<string, ArtifactSnapshotV1[]>();
  for (const m of mounts ?? []) {
    const list = map.get(m.turnId);
    if (list) list.push(m);
    else map.set(m.turnId, [m]);
  }
  return map;
}

export const EMPTY_MOUNTS: readonly ArtifactSnapshotV1[] = [];
