import { useCallback, useState } from 'react';
import { sessionPath, type Session, type Settings } from './api';
import './companion.css';
import type { Exploration } from './shell/curiosity-handoff';
import { recordFromQuery, type CurrentObject } from './current-record';
import { Icon } from './icons';
import { Message } from './message';
import {
  canSteerCompanionTurn, CompanionCorePane, isTurnOnlySession, materialSections, providerDisplayName,
} from './shell/DeskLens';
import { Button } from './ui';
import { chatPath, PageTitle, ReadState, useResource, type ChatLink, type Material, type Resource } from './workspace';

export { canSteerCompanionTurn, isTurnOnlySession, materialSections, providerDisplayName };

type CompanionRouteProps = {
  exploration?: Exploration; onReceived?: (() => void) | undefined;
  settings: Settings | undefined; chats: Resource<ChatLink[]>;
  search?: string | undefined; navSeq?: number | undefined;
  onNavigate?: ((href: string, replace?: boolean) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
};
type RoomProps = CompanionRouteProps & { onNewChat: () => void };

function ChatHistory({ chats, activeId }: { chats: Resource<ChatLink[]>; activeId?: string | undefined }) {
  const historyList = chats.data ?? [];
  if (historyList.length === 0 && chats.data) return null;
  return (
    <aside className="chat-history">
      <div className="subhead"><h2>最近对话</h2></div>
      <ReadState resource={chats} />
      {historyList.map(c => (
        <a href={chatPath(c.id)} key={c.id} aria-current={activeId === c.id ? 'page' : undefined}>
          <Icon name="chat" /><span>{c.title}</span>
        </a>
      ))}
    </aside>
  );
}

export function LegacyReadOnlyChat({
  session, chats, onNavigate, onNewChat,
}: {
  session: Session; chats: Resource<ChatLink[]>;
  onNavigate?: ((href: string, replace?: boolean) => void) | undefined; onNewChat: () => void;
}) {
  const historyList = chats.data ?? [];
  return (
    <>
      <PageTitle title="同伴">
        <div className="companion-title-actions">
          <Button variant="tonal" icon={<Icon name="plus" />} onClick={onNewChat}>新对话</Button>
        </div>
      </PageTitle>
      <div className="chat-layout-scope">
        <div className={historyList.length === 0 ? 'chat-layout chat-layout--empty' : 'chat-layout'}>
          <section className="personal-chat" aria-label="历史对话只读记录">
            <p role="status">这段旧版对话已归档为只读记录，无法继续追问；如需继续学习，请开始新对话。</p>
            {session.turns.length > 0 ? (
              <ol className="chat-thread">
                {session.turns.map((turn, idx) => (
                  <li className="turn" key={turn.turnId ?? `${session.id}:${idx}`}>
                    {turn.answer && <div className="learner-message"><p>{turn.answer}</p></div>}
                    {turn.message && (
                      <article className="companion-turn">
                        <Message text={turn.message} onNavigate={onNavigate} />
                      </article>
                    )}
                  </li>
                ))}
              </ol>
            ) : <p role="status">这条历史对话暂无可展示的回复内容。</p>}
            <div className="companion-title-actions">
              <Button variant="tonal" onClick={onNewChat}>开始新对话</Button>
            </div>
          </section>
          <ChatHistory chats={chats} activeId={session.id} />
        </div>
      </div>
    </>
  );
}

function LinkedChat({ id, onNewChat, ...rest }: RoomProps & { id: string }) {
  const record = useResource<Session>(sessionPath(id));
  if (!record.data) {
    return <><PageTitle title="同伴" /><ReadState resource={record} /><Button variant="text" onClick={onNewChat}>开始新对话</Button></>;
  }
  if (record.data.id !== id) return <p role="alert">无法读取这次对话。</p>;
  if (record.data.caseId === 'riding') {
    return <LegacyReadOnlyChat session={record.data} chats={rest.chats} onNavigate={rest.onNavigate} onNewChat={onNewChat} />;
  }
  if (record.data.caseId !== 'companion') {
    return <><PageTitle title="学习课堂" /><a href={`/classroom?session=${encodeURIComponent(id)}`}>打开这次课堂记录</a></>;
  }
  return <ChatRoom key={record.data.id} mode={record.data.caseId} initial={record.data} onNewChat={onNewChat} {...rest} />;
}

function MaterialChat({ id, prepare, ...rest }: RoomProps & { id: string; prepare: boolean }) {
  const source = useResource<Material>(`/materials/${encodeURIComponent(id)}/reading?purpose=teaching`);
  if (!source.data) return <><PageTitle title="读取材料" /><ReadState resource={source} /><a href="/materials">返回材料</a></>;
  if (source.data.learningUse === false && !isTurnOnlySession({ source: source.data })) {
    return <><PageTitle title="这份原件仅供本人查看" /><a href={`/materials/saved/${id}`}>返回原件</a></>;
  }
  return <ChatRoom key={`material:${id}:${prepare}`} mode="companion" source={source.data} prepare={prepare} {...rest} />;
}

export function Companion({ search, navSeq = 0, onNavigate, ...props }: CompanionRouteProps) {
  const [freshSeq, setFreshSeq] = useState(0);
  const query = new URLSearchParams(search ?? (typeof location !== 'undefined' ? location.search : ''));
  const startNewChat = useCallback(() => {
    setFreshSeq(n => n + 1);
    if (onNavigate) onNavigate('/companion');
    else if (typeof location !== 'undefined') location.assign('/companion');
  }, [onNavigate]);
  const roomProps: RoomProps = { ...props, onNavigate, onNewChat: startNewChat };
  const id = query.get('session');
  if (id) return <LinkedChat key={id} id={id} {...roomProps} />;
  const materialId = query.get('material');
  if (materialId) {
    return <MaterialChat key={`${materialId}:${query.get('mode') ?? ''}`} id={materialId} prepare={query.get('mode') === 'prepare'} {...roomProps} />;
  }
  const entry = recordFromQuery(query);
  if (!entry && query.get('reviewAccount') === '1')
    return <ChatRoom key="review-account" mode="companion" reviewAccount {...roomProps} />;
  if (query.has('record') && !entry) {
    return <><PageTitle title="同伴" /><p role="alert">记录链接已失效，请从原记录重新进入。</p><Button variant="text" onClick={startNewChat}>开始普通对话</Button></>;
  }
  const room = entry ? `${entry.kind}:${entry.id}:${entry.rev}` : 'companion';
  return <ChatRoom key={`new:${room}:${freshSeq}:${navSeq}`} mode="companion" entry={entry} {...roomProps} />;
}

function ChatRoom({
  mode, initial, chats, source, entry, settings, exploration, onReceived, prepare = false, onOpenSettings, onNavigate, onNewChat,
  reviewAccount = false,
}: RoomProps & {
  mode: string; initial?: Session; source?: Material; entry?: CurrentObject | undefined; prepare?: boolean; reviewAccount?: boolean;
}) {
  const [activeId, setActiveId] = useState<string | undefined>(initial?.id);
  const handleSessionCreated = useCallback((id: string) => {
    setActiveId(id);
    history.replaceState(null, '', chatPath(id));
  }, []);
  const historyList = chats.data ?? [];

  return (
    <>
      <PageTitle title="同伴">
        <div className="companion-title-actions"><Button variant="tonal" icon={<Icon name="plus" />} onClick={onNewChat}>新对话</Button></div>
      </PageTitle>
      <div className="chat-layout-scope">
        <div className={historyList.length === 0 ? 'chat-layout chat-layout--empty' : 'chat-layout'}>
          <CompanionCorePane
            mode="page" active caseId={mode} initial={initial} settings={settings} source={source}
            reviewAccount={reviewAccount} curiosity={!reviewAccount && Boolean(exploration)} quote={reviewAccount ? '' : exploration?.quote}
            supplement={exploration?.supplement} onReceived={onReceived}
            startWithReading={!reviewAccount && !exploration && mode === 'companion' && !initial && !source && !entry && !prepare}
            prepare={prepare} entry={entry} onOpenSettings={onOpenSettings} onNavigate={onNavigate}
            onSessionCreated={handleSessionCreated} onReloadChats={chats.reload}
          />
          <ChatHistory chats={chats} activeId={activeId} />
        </div>
      </div>
    </>
  );
}
