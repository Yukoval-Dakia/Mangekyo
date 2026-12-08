import { memo, type ReactNode } from 'react';
import { isCarePauseTurn, type Turn } from '../api';
import type { useConversation } from '../conversation';
import { Mark } from '../icons';
import { Message } from '../message';
import { RelationReceipt } from '../relation-receipt';
import { PageWriteReceipt } from '../textbook/PageWriteReceipt';
import { StudyCards } from '../study-tools';
import { ArtifactView } from '../presentation/ArtifactView';
import { TurnArtifacts, type ApplySnapshot } from '../presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps';
import { CarePauseNotice } from './CarePauseNotice';
import { CompanionWriteReceipt, TurnConsentControl } from './turn-receipts';

/** Shared write-receipts list rendered identically by the full-page Companion
 *  and the docked CompanionDrawer (previously duplicated in both). */
export function TurnWriteReceipts({ turn }: { turn: Turn }) {
  if (!turn.writes?.length) return null;
  return (
    <ul className="read-list" aria-label="学习记录回执">
      {turn.writes.map(item =>
        item.relation ? (
          <RelationReceipt
            key={'relation:' + (item.relation.status === 'proposed' ? item.relation.proposalId : `${item.id}:${item.rev}`)}
            id={item.id}
            rev={item.rev}
            relation={item.relation}
          />
        ) : item.page ? (
          <PageWriteReceipt
            key={item.page.status === 'proposed' ? item.page.proposalId : `${item.id}:${item.rev}`}
            id={item.id}
            rev={item.rev}
            title={item.title}
            page={item.page}
          />
        ) : (
          <CompanionWriteReceipt key={`${item.id}:${item.rev}`} item={item} />
        ),
      )}
    </ul>
  );
}

export type ThreadVariant = 'page' | 'drawer';

export const threadClass = (variant: ThreadVariant, part: 'turn' | 'user' | 'reply') =>
  variant === 'drawer'
    ? part === 'turn'
      ? 'drawer-turn'
      : part === 'user'
        ? 'companion-drawer-user'
        : 'companion-drawer-reply'
    : part === 'turn'
      ? 'turn'
      : part === 'user'
        ? 'learner-message'
        : 'companion-turn';

/** One completed turn in either Companion surface. The drawer keeps its compact styling;
 *  the page adds the copy-markdown action and the teach-back follow-up handled by the caller. */
export const ThreadTurn = memo(function ThreadTurn({
  variant,
  turn,
  sessionId,
  materialId,
  mounts,
  applySnapshot,
  reload,
  onNavigate,
  discuss,
  footer,
}: {
  variant: ThreadVariant;
  turn: Turn;
  sessionId?: string | undefined;
  materialId?: string | undefined;
  mounts: readonly ArtifactSnapshotV1[];
  applySnapshot: ApplySnapshot;
  reload: () => void;
  onNavigate?: ((href: string) => void) | undefined;
  discuss?: ((question: string, answer: string) => void) | undefined;
  footer?: ReactNode;
}) {
  const carePause = isCarePauseTurn(turn);
  return (
    <li className={threadClass(variant, 'turn')}>
      {turn.answer &&
        (variant === 'drawer' ? (
          <div className={threadClass(variant, 'user')}>{turn.answer}</div>
        ) : (
          <div className={threadClass(variant, 'user')}>
            <span>你</span>
            <p>{turn.answer}</p>
          </div>
        ))}
      <article className={threadClass(variant, 'reply')}>
        {variant === 'page' && carePause && (
          <header className="turn-heading">
            <Mark />
            <span>安全支持</span>
          </header>
        )}
        {turn.message && <Message text={turn.message} onNavigate={onNavigate} />}
        {carePause && <CarePauseNotice />}
        {mounts.length > 0 && <TurnArtifacts mounts={[...mounts]} apply={applySnapshot} live={false} />}
        {!!turn.writes?.length && <TurnWriteReceipts turn={turn} />}
        {turn.recall && sessionId && <StudyCards kit={turn.recall} sessionId={sessionId} materialId={materialId} discuss={discuss} />}
        {!carePause && (
          <TurnFootnote
            turn={turn}
            onNavigate={onNavigate}
            extra={
              turn.turnId && turn.backgroundUnderstanding ? (
                <TurnConsentControl turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload} />
              ) : undefined
            }
          />
        )}
        {footer}
      </article>
    </li>
  );
});

/** Pending (streaming) turn shared by both surfaces. */
export function PendingThreadTurn({
  variant,
  chat,
  progress,
  pendingMounts,
  steers,
  onNavigate,
}: {
  variant: ThreadVariant;
  chat: ReturnType<typeof useConversation>;
  progress: string;
  pendingMounts: readonly ArtifactSnapshotV1[];
  steers?: readonly { readonly id: string; readonly text: string }[] | undefined;
  onNavigate?: ((href: string) => void) | undefined;
}) {
  return (
    <li className={threadClass(variant, 'turn')} key={chat.session?.status === 'pending' ? chat.session.currentTurnId : 'sending'}>
      {(chat.sendingAnswer || chat.session?.pendingAnswer) &&
        (variant === 'drawer' ? (
          <div className={threadClass(variant, 'user')}>{chat.sendingAnswer || chat.session?.pendingAnswer}</div>
        ) : (
          <div className={threadClass(variant, 'user')}>
            <span>你</span>
            <p>{chat.sendingAnswer || chat.session?.pendingAnswer}</p>
          </div>
        ))}
      <article className={threadClass(variant, 'reply')}>
        <AgentThinkingSteps chat={chat} progress={progress} />
        {!!steers?.length && (
          <div className="companion-steer-feed" role="status" aria-label="已发出的中途插话">
            {steers.map(item => (
              <p key={item.id} className="companion-steer-note">
                <strong>中途插话已送达：</strong>
                {item.text}
              </p>
            ))}
          </div>
        )}
        {chat.streamingReply && <Message text={chat.streamingReply} streaming onNavigate={onNavigate} />}
        {pendingMounts.length > 0 ? (
          <TurnArtifacts mounts={[...pendingMounts]} apply={chat.applySnapshot} live />
        ) : chat.liveArtifactPreviews.length > 0 ? (
          <div className="live-artifact-previews" aria-live="polite">
            {chat.liveArtifactPreviews.map(preview => {
              const safeMountId = `preview_${preview.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)}`;
              return (
                <div key={preview.id} className="turn-artifact turn-artifact--demo turn-artifact--streaming">
                  <ArtifactView
                    view={{ ...preview.view, streamingState: preview.view.streamingState ?? 'streaming' }}
                    mount={{ mountId: safeMountId, stateRev: 0 }}
                    sessionId={chat.sessionId ?? undefined}
                    readOnly={false}
                    onAction={() => {}}
                  />
                </div>
              );
            })}
          </div>
        ) : null}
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
