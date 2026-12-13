import { companionMarkdown } from '@mangekyo/presentation-runtime';
import { memo, useContext, type ReactNode } from 'react';
import { isCarePauseTurn, type Turn } from '../api';
import { ReadAloudPurposeContext } from '../classroom-voice';
import { teachCompanionMarker } from '../conversation';
import { SaveCuriosity } from '../CuriosityEcho';
import { ReadReply } from '../message';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import type { ApplySnapshot } from '../presentation/TurnArtifact';
import { showUndoToast } from '../ui';
import { CarePauseContext } from './care-pause';
import { ThreadTurn } from './CompanionThreadParts';
import { SmBtn } from './DeskLensParts';
import { isTurnOnlySession } from './private-turn';
import { StandingDirectiveCard } from './StandingDirectiveCard';

export async function copySource(raw: string, message: string) {
  const text = companionMarkdown(raw);
  let ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
  if (!ok && typeof document !== 'undefined') {
    const el = Object.assign(document.createElement('textarea'), { value: text, readOnly: true, style: 'position:fixed;opacity:0' });
    document.body.append(el);
    el.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    el.remove();
  }
  showUndoToast(ok ? { phase: 'success', message, durationMs: 3000 } : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
}

export const CoreTurnItem = memo(function CoreTurnItem(p: {
  closure?: ReactNode;
  variant: 'page' | 'drawer';
  turn: Turn;
  sessionId?: string | undefined;
  materialId?: string | undefined;
  turnOnly?: boolean | undefined;
  mounts: readonly ArtifactSnapshotV1[];
  applySnapshot: ApplySnapshot;
  reload: () => void;
  discuss?: ((q: string, a: string) => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onHint?: ((text: string) => void) | undefined;
}) {
  const { hintRung, message, action } = p.turn;
  const paused = useContext(CarePauseContext).active;
  const label = hintRung === 1 ? '再多给半步' : '展开讲透';
  const footer = !isCarePauseTurn(p.turn) && message?.trim() && (
    <div className="companion-footnote-line">
      {!p.turn.epistemicProbe && p.onHint && action === 'companion_reply' && (hintRung === 1 || hintRung === 2) && (
        <button type="button" className="companion-half-step" onClick={() => p.onHint?.(label)}>{label}</button>
      )}
      {!p.turnOnly && !isTurnOnlySession({ turn: p.turn }) && action === 'companion_reply' && (
        <SaveCuriosity text={companionMarkdown(p.turn.answer?.trim() || message)} />
      )}
      {!p.turn.epistemicProbe && p.variant === 'page' && (
        <SmBtn type="button" onClick={() => void copySource(message, '已复制 Markdown')}>复制 Markdown</SmBtn>
      )}
    </div>
  );
  return (
    <ReadAloudPurposeContext.Provider value={p.turnOnly || isTurnOnlySession({ turn: p.turn }) ? 'turn_only' : undefined}>
      <ReadReply.Provider value={p.variant === 'page'}>
        <ThreadTurn variant={p.variant} turn={p.turn} sessionId={p.sessionId} materialId={p.materialId} mounts={p.mounts}
          applySnapshot={p.applySnapshot} reload={p.reload} discuss={p.discuss} onNavigate={p.onNavigate}
          footer={<>
            {p.closure}{footer}
            {action === 'companion_reply' && !p.turnOnly && !isCarePauseTurn(p.turn) && !isTurnOnlySession({ turn: p.turn }) &&
              p.sessionId && p.turn.turnId && p.turn.standingDirectiveDraft && (
                <StandingDirectiveCard key={p.turn.standingDirectiveDraft.draftId} draft={p.turn.standingDirectiveDraft}
                  sessionId={p.sessionId} turnId={p.turn.turnId} />
              )}
          </>} />
        {!paused && p.variant === 'page' && !p.closure && p.turn.answer?.startsWith(teachCompanionMarker) && !isCarePauseTurn(p.turn) && (
          <li className="turn"><a href="/today?duration=3min">去「今天」选独立练习</a>，找一道需要用到刚才方法的新题，独立作答。</li>
        )}
      </ReadReply.Provider>
    </ReadAloudPurposeContext.Provider>
  );
});
