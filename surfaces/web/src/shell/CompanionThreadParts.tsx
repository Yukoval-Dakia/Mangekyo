import { splitInterleavedTurn, type InterleavedArtifactRef } from '@mangekyo/contracts/presentation';
import { memo, type ReactNode } from 'react';
import { isCarePauseTurn, type Turn } from '../api';
import type { useConversation } from '../conversation';
import { Mark } from '../icons';
import { Message } from '../message';
import { RelationReceipt } from '../relation-receipt';
import { PageWriteReceipt } from '../textbook/PageWriteReceipt';
import { StudyCards } from '../study-tools';
import { ArtifactView } from '../presentation/ArtifactView';
import { isPracticeMount, TurnArtifacts, type ApplySnapshot } from '../presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import type { LiveArtifactPreview } from '../stream-delta';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps';
import { CarePauseNotice } from './CarePauseNotice';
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
  const byKey = new Map(slots.map(s => [s.key, s]));
  const segments = splitInterleavedTurn(message, slots, { streaming });
  let lastTextIdx = -1;
  for (let i = 0; i < segments.length; i++) if (segments[i]!.kind === 'text') lastTextIdx = i;
  return (
    <>
      {segments.map((seg, idx) => {
        if (seg.kind === 'text') {
          return <Message key={`t:${idx}`} text={seg.text} streaming={Boolean(streaming && idx === lastTextIdx)} onNavigate={onNavigate} />;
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
    </>
  );
}

export function TurnWriteReceipts({ turn }: { turn: Turn }) {
  if (!turn.writes?.length) return null;
  return (
    <ul className="read-list" aria-label="学习记录回执">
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

function UserTurnBubble({ variant, text }: { variant: ThreadVariant; text?: string | undefined }) {
  if (!text) return null;
  if (variant === 'drawer') return <div className={threadClass(variant, 'user')}>{text}</div>;
  return <div className={threadClass(variant, 'user')}><span>你</span><p>{text}</p></div>;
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
            <CarePauseNotice />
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
