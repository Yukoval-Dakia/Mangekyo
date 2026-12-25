import {
  companionMarkdown, splitCompanionTurn, stripMkxToFallback, stripPendingSymTail,
} from '@mangekyo/presentation-runtime';
import { memo, useContext, useMemo, type ReactNode } from 'react';
import { isCarePauseTurn, type Turn } from '../api';
import type { useConversation } from '../conversation';
import { Mark } from '../icons';
import { Message, ReadReply } from '../message';
import { RelationReceipt } from '../relation-receipt';
import { SpeechReadAloudButton } from '../shared/SpeechControls';
import { PageWriteReceipt } from '../textbook/PageWriteReceipt';
import { MkxBlock } from '../presentation/mkx/MkxBlock';
import { useVisualMode } from '../presentation/visual-mode';
import { PageDocStateProvider } from '../presentation/page-doc-state.ts';
import { TurnArtifacts, type ApplySnapshot } from '../presentation/TurnArtifact';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import { AgentThinkingSteps, TurnFootnote } from './AgentThinkingSteps';
import type { HintOpenGateState } from './companion-paper-hints';
import { SmBtn } from './DeskLensParts';
import { stripCitationsText } from './inline-citations';
import { CompanionWriteReceipt, TurnConsentControl } from './turn-receipts';

export function HintOpenGate({ gate }: { readonly gate: HintOpenGateState }) {
  return (
    <div className="companion-hint-gate" role="status">
      <span>{gate.phase === 'opening' ? '正在核对本题提示记录…' : (gate.error ?? '提示记录暂未确认，请重试（不影响正常交卷）。')}</span>
      {gate.phase === 'open_failed' && (
        <SmBtn type="button" v="tonal" onClick={gate.retry}>重试显示提示</SmBtn>
      )}
    </div>
  );
}

export function InterleavedTurnBody({
  message, mounts, streaming, applySnapshot, live, sessionId, onNavigate,
}: {
  message: string; mounts: readonly ArtifactSnapshotV1[];
  streaming?: boolean | undefined; applySnapshot?: ApplySnapshot | undefined; live: boolean;
  sessionId?: string | undefined; onNavigate?: ((href: string) => void) | undefined;
}) {
  const readReply = useContext(ReadReply);
  const simple = useVisualMode() === 'simple';
  const visible = streaming ? stripPendingSymTail(message) : message;
  const segments = splitCompanionTurn(simple ? stripMkxToFallback(visible) : visible, streaming);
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
        return <MkxBlock key={`mkx:${idx}`} {...seg} streaming={Boolean(streaming && !seg.closed)} />;
      })}
      {mounts.length > 0 && <TurnArtifacts mounts={[...mounts]} apply={applySnapshot} live={live} />}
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
const QUOTE_HEADER_RE = /^【引用(?:学习项|当前页面)：([^\n】]+)】(?:\n([\s\S]*))?$/;
const FEYNMAN_PROMPT_RE = /^\[活动：我来教同伴\]\n([\s\S]*)$/;
const sanitizeHeader = (text: string) => text.replace(/[\r\n]+/g, ' ').replace(/】/g, ' ').trim();
type PivotFields = { readonly excerpt?: string | undefined; readonly idea?: string | undefined };
type ParsedPivot = { readonly kind: string; readonly topic?: string | undefined } & PivotFields;

export type ParsedStructuredQuote = {
  readonly title: string;
  readonly topic?: string | undefined;
  readonly excerpt: string;
  readonly userText: string;
};

export type FormattedUserBubble = {
  readonly badge?: string | undefined;
  readonly excerpt?: string | undefined;
  readonly text: string;
};

export function encodeStructuredQuote(input: {
  readonly kind: 'item' | 'page';
  readonly title: string;
  readonly topic?: string | undefined;
  readonly excerpt?: string | undefined;
}): string {
  const label = input.kind === 'page' ? '引用当前页面' : '引用学习项';
  const title = sanitizeHeader(input.title) || (input.kind === 'page' ? '当前页面' : '学习项');
  const topic = input.topic ? sanitizeHeader(input.topic) : '';
  const excerpt = (input.excerpt ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 800);
  const lines = [`【${label}：${title}】`];
  if (topic) lines.push(`主题：${topic}`);
  if (excerpt) {
    for (const line of excerpt.split('\n')) lines.push(line ? `> ${line}` : '>');
  }
  return lines.join('\n');
}

export function parseStructuredQuote(raw: string): ParsedStructuredQuote | undefined {
  const match = QUOTE_HEADER_RE.exec(raw.trim());
  if (!match) return undefined;
  const title = match[1]!.trim();
  const rest = match[2] ?? '';
  if (!rest) return { title, excerpt: '', userText: '' };
  const lines = rest.split('\n');
  let i = 0;
  let topic: string | undefined;
  if (lines[i]?.startsWith('主题：')) {
    topic = lines[i]!.slice('主题：'.length).trim() || undefined;
    i += 1;
  }
  if (i >= lines.length) return { title, topic, excerpt: '', userText: '' };
  if (lines[i] === '') {
    return { title, topic, excerpt: '', userText: lines.slice(i + 1).join('\n').trim() };
  }
  if (lines[i]!.startsWith('>')) {
    const quoted: string[] = [];
    while (i < lines.length && lines[i]!.startsWith('>')) {
      const line = lines[i]!;
      quoted.push(line.startsWith('> ') ? line.slice(2) : line.slice(1));
      i += 1;
    }
    if (lines[i] === '') i += 1;
    return { title, topic, excerpt: quoted.join('\n').trim(), userText: lines.slice(i).join('\n').trim() };
  }
  const split = lines.slice(i).join('\n').split('\n\n');
  return {
    title,
    topic,
    excerpt: split[0]!.trim(),
    userText: split.length > 1 ? split.slice(1).join('\n\n').trim() : '',
  };
}

function parsePivotFields(rest: string): PivotFields {
  const excerpt: string[] = [];
  const idea: string[] = [];
  let target: 'excerpt' | 'idea' | undefined;
  for (const line of rest.split('\n')) {
    if (line.startsWith('题干/段落：')) {
      target = 'excerpt';
      excerpt.push(line.slice('题干/段落：'.length));
    } else if (line.startsWith('我目前的思路：')) {
      target = 'idea';
      idea.push(line.slice('我目前的思路：'.length));
    } else if (target === 'excerpt') excerpt.push(line);
    else if (target === 'idea') idea.push(line);
  }
  const join = (lines: string[]) => lines.join('\n').trim() || undefined;
  return { excerpt: join(excerpt), idea: join(idea) };
}

function parsePivot(raw: string): ParsedPivot | undefined {
  const match = PIVOT_PROMPT_RE.exec(raw);
  if (!match) return undefined;
  const [, kind = '', head = '', rest = ''] = match;
  const topic = /「([^」]+)」/.exec(head)?.[1];
  return { kind, topic, ...parsePivotFields(rest) };
}

function pivotSummary(kind: string, topic?: string): string {
  if (kind === '换个视角看') return topic ? `想换个视角理解「${topic}」` : '想换个角度看这道题';
  if (kind === '微支架') {
    return topic ? `在「${topic}」这一步需要一点提示` : '需要这一步的思路提示';
  }
  if (kind === '温和止损') {
    return topic ? `先看清「${topic}」的关键思路` : '先看清这道题的关键思路';
  }
  return topic ? `请帮我拆解「${topic}」的概念卡点` : '请帮我拆解这个概念卡点';
}

export function formatCopilotQuote(raw: string): { readonly badge?: string; readonly text: string } {
  const pivot = parsePivot(raw.trim());
  if (!pivot) {
    const formatted = formatUserBubbleText(raw);
    return {
      ...(formatted.badge ? { badge: formatted.badge } : {}),
      text: [formatted.excerpt, formatted.text].filter(Boolean).join('\n\n'),
    };
  }
  const text = [
    pivotSummary(pivot.kind, pivot.topic),
    pivot.excerpt ? `题目：${pivot.excerpt}` : '',
    pivot.idea ? `我的思路：${pivot.idea}` : '',
  ].filter(Boolean).join('\n\n');
  return { badge: pivot.kind, text };
}

export function formatUserBubbleText(raw: string): FormattedUserBubble {
  const trimmed = raw.trim();
  const feynman = FEYNMAN_PROMPT_RE.exec(trimmed);
  if (feynman) {
    const rest = feynman[1]!.trim();
    const quoted = parseStructuredQuote(rest);
    if (quoted) {
      return {
        badge: `我来教同伴 · 引用 · ${quoted.title}`,
        ...(quoted.excerpt ? { excerpt: quoted.excerpt } : {}),
        text: quoted.userText || (quoted.excerpt ? '' : '我来用自己的话讲给你听'),
      };
    }
    return { badge: '我来教同伴', text: rest || '我来用自己的话讲给你听' };
  }
  // 课堂把提示与本人追问用空行分隔。只摘要提示，保留追问里的段落和演算。
  const cited = trimmed.startsWith('引用提示：');
  const source = cited ? trimmed.slice('引用提示：'.length) : trimmed;
  const boundary = cited ? source.indexOf('\n\n') : -1;
  const pivot = parsePivot(boundary < 0 ? source : source.slice(0, boundary));
  if (pivot) {
    const summary = pivotSummary(pivot.kind, pivot.topic);
    const text = pivot.idea ? `${summary}\n我的思路：${pivot.idea}` : summary;
    return { badge: pivot.kind, text: boundary < 0 ? text : text + source.slice(boundary) };
  }
  const quoted = parseStructuredQuote(trimmed);
  if (quoted) {
    return {
      badge: `引用 · ${quoted.title}`,
      ...(quoted.excerpt ? { excerpt: quoted.excerpt } : {}),
      text: quoted.userText || (quoted.excerpt ? '' : quoted.title),
    };
  }
  return { text: trimmed };
}

export function UserTurnBubble({ variant, text }: { variant: ThreadVariant; text?: string | undefined }) {
  if (!text) return null;
  const formatted = formatUserBubbleText(text);
  const quoteBlock = formatted.excerpt ? (
    <blockquote
      className="learner-message-quote"
      style={{
        margin: formatted.text ? '4px 0 6px' : '4px 0 0',
        paddingInlineStart: '10px',
        borderInlineStart: '2px solid currentColor',
        opacity: 0.84,
      }}
    >
      {formatted.excerpt}
    </blockquote>
  ) : null;
  if (variant === 'drawer') {
    return (
      <div className={threadClass(variant, 'user')}>
        {formatted.badge && <span className="learner-message-badge">{formatted.badge}</span>}
        {quoteBlock}
        {formatted.text && <p>{formatted.text}</p>}
      </div>
    );
  }
  return (
    <div className={threadClass(variant, 'user')}>
      <span>你{formatted.badge ? ` · ${formatted.badge}` : ''}</span>
      {quoteBlock}
      {formatted.text && <p>{formatted.text}</p>}
    </div>
  );
}

/** One completed turn in either Companion surface. */
export const ThreadTurn = memo(function ThreadTurn({
  variant, turn, sessionId, mounts, applySnapshot, reload, onNavigate, footer, interactions, hintGate,
}: {
  variant: ThreadVariant; turn: Turn; sessionId?: string | undefined;
  mounts: readonly ArtifactSnapshotV1[]; applySnapshot: ApplySnapshot; reload: () => void;
  onNavigate?: ((href: string) => void) | undefined;
  footer?: ReactNode;
  interactions?: ReactNode;
  hintGate?: HintOpenGateState | undefined;
}) {
  const carePause = isCarePauseTurn(turn);
  if (turn.interrupted) {
    const label = turn.failureKind === 'length'
      ? '未完成 · 回复达到长度上限'
      : '未完成 · 本轮未能完成';
    const partial = turn.failureKind !== 'evidence' && turn.failureKind !== 'workspace' && turn.interruptedReply?.trim()
      ? turn.interruptedReply : undefined;
    return (
      <li className={threadClass(variant, 'turn')} data-interrupted="true">
        <UserTurnBubble variant={variant} text={turn.answer} />
        {interactions}
        <article className={threadClass(variant, 'reply')}>
          {hintGate ? (
            <HintOpenGate gate={hintGate} />
          ) : (
            <>
              {partial ? (
                <details className="companion-interrupted-history">
                  <summary>{label}（展开查看中断片段）</summary>
                  <Message text={companionMarkdown(partial)} interrupted onNavigate={onNavigate} />
                </details>
              ) : (
                <p className="companion-interrupted-history" role="status">{label}</p>
              )}
              {!!turn.writes?.length && <TurnWriteReceipts turn={turn} />}
            </>
          )}
        </article>
      </li>
    );
  }
  return (
    <li className={threadClass(variant, 'turn')}>
      <UserTurnBubble variant={variant} text={turn.answer} />
      {interactions}
      <article className={threadClass(variant, 'reply')}
        data-gloss-turn={!hintGate && !carePause && !turn.recall && turn.action === 'companion_reply' ? turn.turnId : undefined}>
        {hintGate ? (
          <HintOpenGate gate={hintGate} />
        ) : (
          <>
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
            {turn.recall && !carePause && (
              <section className="study-cards" aria-label="当时的自测">
                <h4>{turn.recall.title}</h4>
                <ol>{turn.recall.items.map(({ prompt, learnerAnswer }, i) => (
                  <li key={i}>{prompt}{learnerAnswer && <p>我的回答：{learnerAnswer}</p>}</li>
                ))}</ol>
              </section>
            )}
            {!carePause && (
              <TurnFootnote
                turn={turn} onNavigate={onNavigate}
                extra={turn.turnId && turn.backgroundUnderstanding ? (
                  <TurnConsentControl
                    turnId={turn.turnId} grant={turn.backgroundUnderstanding} reload={reload}
                  />
                ) : undefined}
              />
            )}
            {footer}
          </>
        )}
      </article>
    </li>
  );
});

/** Pending (streaming) turn shared by both surfaces. */
export function PendingThreadTurn({
  variant, chat, progress, pendingMounts, steers, onNavigate, interactions, hintGate,
}: {
  interactions?: ReactNode;
  variant: ThreadVariant; chat: ReturnType<typeof useConversation>; progress: string;
  pendingMounts: readonly ArtifactSnapshotV1[]; steers?: readonly { readonly id: string; readonly text: string }[] | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  hintGate?: HintOpenGateState | undefined;
}) {
  return (
    <li className={threadClass(variant, 'turn')} key={chat.session?.status === 'pending' ? chat.session.currentTurnId : 'sending'}>
      <UserTurnBubble variant={variant} text={chat.sendingAnswer || chat.session?.pendingAnswer} />
      {interactions}
      <article className={threadClass(variant, 'reply')}>
        <AgentThinkingSteps chat={chat} progress={progress} />
        {!!steers?.length && (
          <div className="companion-steer-feed" role="status" aria-label="已发出的中途插话">
            {steers.map(item => <p key={item.id} className="companion-steer-note"><strong>中途插话已送达：</strong>{item.text}</p>)}
          </div>
        )}
        {hintGate ? (
          <HintOpenGate gate={hintGate} />
        ) : (
          <InterleavedTurnBody
            message={chat.streamingReply ?? ''} mounts={pendingMounts}
            streaming applySnapshot={chat.applySnapshot} live
            sessionId={chat.sessionId ?? undefined} onNavigate={onNavigate}
          />
        )}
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
